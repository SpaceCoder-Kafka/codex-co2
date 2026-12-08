using System.Security.Cryptography;
using System.Text.Json;

namespace CodexCo2;

internal sealed record UpdateCandidate(string Version, string Build, string Channel);
internal sealed record UpdateResult(UpdateCandidate? Candidate, string? FileName = null, string? SHA256 = null);
internal sealed class UnsupportedUpdateException : IOException { }

// This controller has no WebView, WinForms or process dependencies. In
// particular, a late shutdown completion cannot authorize a cancelled update.
internal sealed class WindowsUpdates
{
    private readonly Func<string, string, Action<string, double?>, CancellationToken, Task<UpdateResult>> worker;
    private readonly Func<CancellationToken, Task<bool>> prepare;
    private readonly Action<string> launch;
    private readonly Func<string> createDirectory;
    private readonly Action<string, UpdateCandidate>? validateInstaller;
    private CancellationTokenSource? operation;
    private bool checkedThisSession;
    private DateTimeOffset? lastAttempt;
    private UpdateCandidate? candidate;
    private string phase = "idle";
    private string? message;
    private double? progress;
    public bool Configured { get; }
    public bool CanInstall { get; }
    public bool InstallationAuthorized { get; private set; }
    public bool Busy => operation is not null;
    public string Phase => phase;
    public bool HasCandidate => candidate is not null;
    public string NativeMessage => message ?? (candidate is not null ? $"可更新到 {candidate.Version} (Build {candidate.Build})。"
        : phase == "upToDate" ? "当前已是最新版本" : phase == "checking" ? "正在检查更新…" : "尚未检查更新");
    public DateTimeOffset? LastChecked { get; private set; }
    public Action? Changed { get; set; }

    public WindowsUpdates(bool configured, bool canInstall, DateTimeOffset? lastChecked,
        Func<string> createDirectory,
        Func<string, string, Action<string, double?>, CancellationToken, Task<UpdateResult>> worker,
        Func<CancellationToken, Task<bool>> prepare, Action<string> launch, Action<string, UpdateCandidate>? validateInstaller = null)
    {
        Configured = configured; CanInstall = configured && canInstall; LastChecked = lastChecked;
        this.createDirectory = createDirectory; this.worker = worker; this.prepare = prepare; this.launch = launch;
        this.validateInstaller = validateInstaller;
        if (!configured) message = "更新配置尚未完成，请前往 GitHub 下载。";
        else if (!canInstall) message = "便携版可检查更新；安装新版本请前往 GitHub 下载。";
    }

    public object State => new { phase, message, progress, version = candidate?.Version, build = candidate?.Build,
        lastChecked = LastChecked?.ToString("O") };

    public static bool IsDue(DateTimeOffset? lastChecked, DateTimeOffset now) => lastChecked is null
        || now - lastChecked.Value >= TimeSpan.FromHours(24);

    private void Publish(string next, string? detail = null, double? value = null)
    {
        phase = next; message = detail; progress = value; Changed?.Invoke();
    }

    public async Task CheckAsync(bool force = false)
    {
        var now = DateTimeOffset.UtcNow;
        if (Busy || InstallationAuthorized || !Configured || (!force &&
            (lastAttempt is not null && now - lastAttempt.Value < TimeSpan.FromMinutes(5)
                || checkedThisSession && !IsDue(LastChecked, now)))) return;
        // Failed/cancelled automatic checks also get a short session-only
        // cooldown. Opening About repeatedly must not create a retry loop.
        lastAttempt = now;
        using var current = new CancellationTokenSource(TimeSpan.FromMinutes(2)); operation = current;
        string? directory = null;
        try
        {
            Publish("checking"); directory = createDirectory();
            var result = await worker("check", directory, (_, _) => { }, current.Token);
            current.Token.ThrowIfCancellationRequested();
            candidate = result.Candidate; LastChecked = DateTimeOffset.UtcNow; checkedThisSession = true;
            Publish(candidate is null ? "upToDate" : "available", !CanInstall ? "便携版可检查更新；安装新版本请前往 GitHub 下载。" : null);
        }
        catch (OperationCanceledException) { Publish("idle", "更新已取消"); }
        catch (UnsupportedUpdateException) { Publish("error", "最新版本要求更新的 Windows，请前往 GitHub 查看。"); }
        catch { Publish("error", "检查更新失败，请检查网络后重试。"); }
        finally { if (operation == current) operation = null; Remove(directory); }
    }

    public async Task InstallAsync()
    {
        if (Busy || InstallationAuthorized) return;
        if (!CanInstall) { Publish("error", "当前安装无法自动更新，请前往 GitHub 下载。"); return; }
        using var current = new CancellationTokenSource(TimeSpan.FromMinutes(30)); operation = current;
        string? directory = null; var keepInstaller = false;
        try
        {
            directory = createDirectory(); Publish("checking");
            var result = await worker("download", directory, (next, value) =>
            {
                if (!current.IsCancellationRequested && next is "checking" or "downloading" or "extracting") Publish(next, value: value);
            }, current.Token);
            current.Token.ThrowIfCancellationRequested();
            candidate = result.Candidate; LastChecked = DateTimeOffset.UtcNow; checkedThisSession = true;
            if (candidate is null) { Publish("upToDate"); return; }
            var file = VerifyInstaller(directory, result);
            validateInstaller?.Invoke(file, candidate);
            Publish("ready");
            if (!await prepare(current.Token)) throw new IOException("Sharing service did not stop");
            current.Token.ThrowIfCancellationRequested();
            // No await between the final cancellation gate and the native
            // launch: on the UI thread this is one authorization transition.
            VerifyInstaller(directory, result);
            validateInstaller?.Invoke(file, candidate);
            InstallationAuthorized = true; Publish("installing");
            try { launch(file); keepInstaller = true; }
            catch { InstallationAuthorized = false; throw; }
        }
        catch (OperationCanceledException) { Publish("idle", "更新已取消"); }
        catch (UnsupportedUpdateException) { Publish("error", "最新版本要求更新的 Windows，请前往 GitHub 查看。"); }
        catch { Publish("error", "更新下载或验证失败，请重试。"); }
        finally { if (operation == current) operation = null; if (!keepInstaller) Remove(directory); }
    }

    public void Cancel() { if (!InstallationAuthorized) operation?.Cancel(); }
    private static void Remove(string? directory) { if (directory is not null) try { Directory.Delete(directory, true); } catch { } }

    internal static string VerifyInstaller(string directory, UpdateResult result)
    {
        if (result.FileName != "installer.exe" || result.SHA256 is not { Length: 64 } digest
            || digest.Any(c => !Uri.IsHexDigit(c))) throw new IOException("Invalid installer response");
        var file = Path.Combine(directory, "installer.exe");
        for (var entry = new DirectoryInfo(directory); entry is not null; entry = entry.Parent)
            if (!entry.Exists || (entry.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Unsafe update directory");
        if ((File.GetAttributes(file) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) throw new IOException("Unsafe installer");
        using var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (input.Length < 64 || input.ReadByte() != 'M' || input.ReadByte() != 'Z') throw new IOException("Invalid installer");
        input.Position = 0;
        if (!string.Equals(Convert.ToHexString(SHA256.HashData(input)), digest, StringComparison.OrdinalIgnoreCase)) throw new IOException("Installer digest mismatch");
        return file;
    }
}
