using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using CodexCo2;

void Check(bool value) { if (!value) throw new Exception("Synthetic Windows policy test failed"); }
var pair = Policy.CreateApiCertificate("192.168.44.14");
using (var leaf = X509Certificate2.CreateFromPem(pair.Cert, pair.Key))
{
    Check(leaf.HasPrivateKey && leaf.MatchesHostname("192.168.44.14", allowCommonName: false));
    Check(!leaf.MatchesHostname("192.168.44.15") && !leaf.MatchesHostname("localhost"));
    Check(!pair.Cert.Contains("PRIVATE KEY") && leaf.NotAfter.ToUniversalTime() > DateTime.UtcNow.AddDays(364));
}
foreach (var invalidAddress in new[] { "127.0.0.1", "203.0.113.1", "192.168.044.14", "::1" })
{
    try { Policy.CreateApiCertificate(invalidAddress); Check(false); }
    catch (ArgumentException) { }
}
var token = new string('A', 43);
var fragment = "#room=synthetic-room&invite=" + token + "&k=" + token;
foreach (var host in new[] { "https://synthetic.example/", "http://10.1.2.3:8080/", "http://172.16.2.3:8080/", "http://192.168.1.2:8090/",
    "http://synthetic-mac.local:35001/", "http://a.local:8080/", "http://v4-c0a82814.synthetic-co2-35001.local:35001/" })
    Check(Policy.Invitation(host + fragment));
foreach (var raw in new[] {
    "http://127.0.0.1:8080/", "http://203.0.113.1:8080/", "http://100.64.0.1:8080/", "http://172.32.1.2:8080/",
    "http://192.168.001.2:8080/", "http://%31%30.1.2.3:8080/", "http://10.1.2.3/", "http://internal.example:8080/",
    "http://localhost.local:8080/", "http://synthetic.local/", "http://synthetic.local:65536/", "http://sub.synthetic.local:8080/", "http://synthetic.local.example:8080/",
    "http://v4-7f000001.synthetic-co2-8080.local:8080/", "http://v4-c0a82814.synthetic-co2-35001.local:8080/",
    "http://synthetic.local.:8080/", "http://-synthetic.local:8080/", "http://synthetic-.local:8080/", "http://syn_thetic.local:8080/",
    "http://%73ynthetic.local:8080/", "http://" + new string('x', 64) + ".local:8080/",
    "https://synthetic.example/path/", "https://synthetic.example/?unexpected=1", "file:///tmp/" }) Check(!Policy.Invitation(raw + fragment));
Check(!Policy.Invitation("https://synthetic.example/" + fragment + "&invite=" + token));
Check(!Policy.Invitation("https://synthetic.example/#room=synthetic-room&invite=" + token));
Check(!Policy.Invitation("https://synthetic.example/" + fragment + "&k=" + token));
Check(!Policy.Invitation("https://synthetic.example/" + fragment[..^43] + new string('B', 43)));
Check(!Policy.Invitation("https://synthetic.example/" + fragment + "&scope="));
Check(!Policy.Invitation("https://synthetic.example/" + fragment + "\n"));
Check(!Policy.Invitation("https://synthetic.example/#room=synthetic-room&invite=" + new string('B', 43)));
Check(Policy.ManagerUrl("http://127.0.0.1:31001/owner#synthetic", out var origin));
Check(Policy.SameOrigin(origin, "http://127.0.0.1:31001/owner.js"));
foreach (var raw in new[] { "https://127.0.0.1:31001/", "http://localhost:31001/", "http://127.0.0.1:31002/", "http://user@127.0.0.1:31001/", "file:///tmp/" })
    Check(!Policy.SameOrigin(origin, raw));
foreach (var raw in new[] { "http://127.0.0.1/", "http://localhost:31001/", "https://127.0.0.1:31001/", "http://user@127.0.0.1:31001/" })
    Check(!Policy.ManagerUrl(raw, out _));
var valid = JsonSerializer.SerializeToElement(new { requestId = "copy-1", url = "https://synthetic.example/" + fragment });
Check(Policy.CopyRequest(valid, out var id, out _) && id == "copy-1");
Check(!Policy.CopyRequest(JsonSerializer.SerializeToElement(new { requestId = "copy-1", url = "https://synthetic.example/" + fragment, extra = true }), out _, out _));
Check(Policy.ProjectLink("issues") == Policy.Repository + "/issues/new?template=bug_report.yml");
Check(Policy.ProjectLink("https://untrusted.example/") is null);
foreach (var action in new[] { "info", "check", "install", "cancel", "dismissStar" })
{
    Check(Policy.UpdateAction(JsonSerializer.SerializeToElement(new { action })) == action);
    Check(Policy.UpdateAction(JsonSerializer.SerializeToElement(new { action, path = "untrusted" })) is null);
}
Check(Policy.UpdateAction(JsonSerializer.SerializeToElement(new { action = "openLink", link = "releases" })) == "openLink");
Check(Policy.UpdateAction(JsonSerializer.SerializeToElement(new { action = "openLink", link = "https://untrusted.example" })) is null);
Check(Policy.UpdateAction(JsonSerializer.SerializeToElement(new { action = "shell" })) is null);
Check(Policy.DiagnosticsRequest(JsonSerializer.SerializeToElement(new { action = "collect", requestId = 1 }), out var diagnosticsId) && diagnosticsId == 1);
foreach (var value in new object[] { 0, -1, 1_000_000_001, 1.5, true, "1" })
    Check(!Policy.DiagnosticsRequest(JsonSerializer.SerializeToElement(new { action = "collect", requestId = value }), out _));
Check(!Policy.DiagnosticsRequest(JsonSerializer.SerializeToElement(new { action = "collect", requestId = 1, path = "synthetic" }), out _));
var diagnosticRuntime = Path.Combine(Path.GetTempPath(), "co2-native-diagnostics-" + Guid.NewGuid().ToString("N"), ".coop");
try
{
    var exports = Path.Combine(diagnosticRuntime, "diagnostics", "exports");
    Directory.CreateDirectory(exports);
    var exportName = "Codex-Co2-diagnostics-20261205T010203Z-0123abcd.json";
    File.WriteAllText(Path.Combine(exports, exportName), "{}");
    Check(Policy.DiagnosticsFile(exportName, diagnosticRuntime, out var exported) && exported == Path.Combine(exports, exportName));
    foreach (var name in new[] { "../" + exportName, "nested/" + exportName, exportName + "\n", exportName + ".tmp", "chosen.json",
        "Codex-Co2-diagnostics-20261205T010203Z-ABCDEF01.json", "Codex-Co2-diagnostics-20261205T010204Z-0123abcd.json" })
        Check(!Policy.DiagnosticsFile(name, diagnosticRuntime, out _));
    if (!OperatingSystem.IsWindows())
    {
        var alias = "Codex-Co2-diagnostics-20261205T010205Z-0123abcd.json";
        File.CreateSymbolicLink(Path.Combine(exports, alias), Path.Combine(exports, exportName));
        Check(!Policy.DiagnosticsFile(alias, diagnosticRuntime, out _));
        Directory.Move(exports, exports + ".original");
        Directory.CreateSymbolicLink(exports, exports + ".original");
        Check(!Policy.DiagnosticsFile(exportName, diagnosticRuntime, out _));
    }
}
finally { Directory.Delete(Path.GetDirectoryName(diagnosticRuntime)!, true); }
var runtime = Path.GetFullPath("synthetic runtime");
var marketplace = Path.Combine(runtime, "desktop-app-plugin", ".agents", "plugins", "marketplace.json");
var runtimeId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(runtime)))[..12].ToLowerInvariant();
var idText = "12345678-1234-4234-8234-123456789abc";
var detail = "codex://plugins/co2-desktop-bridge?marketplacePath=" + Uri.EscapeDataString(marketplace).Replace("%20", "+");
var launch = $"codex://plugins/co2-desktop-bridge%40codex-co2-local-{runtimeId}/app/start_bridge?path=%2F%3Fnonce%3D{idText}";
Check(Policy.DesktopBridgeLink(detail, runtime, out _));
Check(Policy.DesktopBridgeLink(launch, runtime, out _));
Check(Policy.DesktopBridgeLink("codex://threads/wake/" + idText, runtime, out _));
foreach (var raw in new[] { detail + "&unexpected=1", detail.Replace("marketplace.json", "foreign.json"), launch.Replace(runtimeId, "ffffffffffff"),
    launch.Replace("start_bridge", "other_tool"), launch + "#extra", "https://threads/wake/" + idText, "codex://threads/wake/../" + idText,
    "codex://threads/wake/" + idText + "?unexpected=1" })
    Check(!Policy.DesktopBridgeLink(raw, runtime, out _));
await UpdateTests();
Console.WriteLine("Windows native policy synthetic tests passed");

async Task UpdateTests()
{
    var now = DateTimeOffset.UtcNow;
    Check(WindowsUpdates.IsDue(null, now));
    Check(!WindowsUpdates.IsDue(now, now));
    Check(!WindowsUpdates.IsDue(now.AddHours(1), now));
    Check(!WindowsUpdates.IsDue(now.AddSeconds(-86399), now));
    Check(WindowsUpdates.IsDue(now.AddDays(-1), now));
    var root = Path.Combine(Directory.Exists("/private/tmp") ? "/private/tmp" : Path.GetTempPath(), "co2-update-synthetic-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(root);
    try
    {
        var installs = 0; var workers = 0; var preparations = 0;
        TaskCompletionSource<bool>? pendingPreparation = null;
        var prepared = true;
        var payload = new byte[128]; payload[0] = (byte)'M'; payload[1] = (byte)'Z';
        var hash = Convert.ToHexString(SHA256.HashData(payload));
        var candidate = new UpdateCandidate("0.7.0", "101", "preview");
        string MakeDirectory() { var value = Path.Combine(root, Guid.NewGuid().ToString("N")); Directory.CreateDirectory(value); return value; }
        Task<UpdateResult> Worker(string action, string directory, Action<string, double?> state, CancellationToken token)
        {
            workers++;
            if (action == "download") { File.WriteAllBytes(Path.Combine(directory, "installer.exe"), payload); state("downloading", .5); }
            return Task.FromResult(new UpdateResult(candidate, "installer.exe", hash));
        }
        var updater = new WindowsUpdates(true, true, now, MakeDirectory, Worker,
            async token => { preparations++; return pendingPreparation is null ? prepared : await pendingPreparation.Task; }, _ => installs++);
        await updater.CheckAsync();
        Check(workers == 1 && updater.Phase == "available");
        await updater.CheckAsync(); Check(workers == 1);
        await updater.CheckAsync(true); Check(workers == 2);

        pendingPreparation = new TaskCompletionSource<bool>();
        var cancelled = updater.InstallAsync();
        Check(updater.Busy && preparations == 1 && updater.Phase == "ready");
        await updater.InstallAsync(); Check(preparations == 1);
        updater.Cancel(); pendingPreparation.SetResult(true); await cancelled;
        Check(installs == 0 && !updater.InstallationAuthorized && updater.Phase == "idle" && !updater.Busy);

        pendingPreparation = null; prepared = false;
        await updater.InstallAsync();
        Check(installs == 0 && !updater.InstallationAuthorized && updater.Phase == "error");
        prepared = true; await updater.InstallAsync();
        Check(installs == 1 && updater.InstallationAuthorized && updater.Phase == "installing");
        updater.Cancel(); await updater.InstallAsync(); Check(installs == 1);

        var portable = new WindowsUpdates(true, false, null, MakeDirectory, Worker, _ => Task.FromResult(true), _ => installs++);
        await portable.CheckAsync(); Check(portable.HasCandidate && !portable.CanInstall);
        await portable.InstallAsync(); Check(installs == 1 && portable.Phase == "error");

        var lateWorker = new TaskCompletionSource<UpdateResult>();
        var cancellation = new WindowsUpdates(true, true, null, MakeDirectory, (_, _, _, _) => lateWorker.Task,
            _ => Task.FromResult(true), _ => installs++);
        var pendingCheck = cancellation.CheckAsync(); cancellation.Cancel();
        lateWorker.SetResult(new UpdateResult(candidate)); await pendingCheck;
        Check(!cancellation.HasCandidate && cancellation.LastChecked is null && cancellation.Phase == "idle");
        var launchFailure = new WindowsUpdates(true, true, null, MakeDirectory, Worker,
            _ => Task.FromResult(true), _ => throw new IOException("Synthetic launch failure"));
        await launchFailure.InstallAsync();
        Check(!launchFailure.InstallationAuthorized && launchFailure.Phase == "error");
        var unsupported = new WindowsUpdates(true, true, null, MakeDirectory,
            (_, _, _, _) => throw new UnsupportedUpdateException(), _ => Task.FromResult(true), _ => installs++);
        await unsupported.CheckAsync();
        Check(unsupported.Phase == "error" && unsupported.NativeMessage == "最新版本要求更新的 Windows，请前往 GitHub 查看。");
        await unsupported.InstallAsync();
        Check(unsupported.Phase == "error" && !unsupported.InstallationAuthorized && installs == 1);
        var failures = 0;
        var retry = new WindowsUpdates(true, true, null, MakeDirectory,
            (_, _, _, _) => { failures++; throw new IOException("Synthetic network failure"); },
            _ => Task.FromResult(true), _ => installs++);
        await retry.CheckAsync(); await retry.CheckAsync(); Check(failures == 1);
        await retry.CheckAsync(true); Check(failures == 2);

        var unsafeDirectory = MakeDirectory(); var installer = Path.Combine(unsafeDirectory, "installer.exe");
        File.WriteAllBytes(installer, payload);
        Check(WindowsUpdates.VerifyInstaller(unsafeDirectory, new UpdateResult(candidate, "installer.exe", hash)) == installer);
        bool Reject(UpdateResult result) { try { WindowsUpdates.VerifyInstaller(unsafeDirectory, result); return false; } catch { return true; } }
        Check(Reject(new UpdateResult(candidate, "../installer.exe", hash)));
        Check(Reject(new UpdateResult(candidate, "installer.exe", new string('0', 64))));
        File.WriteAllText(installer, "not an executable");
        Check(Reject(new UpdateResult(candidate, "installer.exe", hash)));
    }
    finally { Directory.Delete(root, true); }
}
