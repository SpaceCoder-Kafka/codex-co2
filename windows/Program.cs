using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace CodexCo2;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        var platform = PlatformBridge.Run(args);
        if (platform.HasValue) return platform.Value;
        ApplicationConfiguration.Initialize();
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 17763))
        {
            MessageBox.Show("Codex Co² requires Windows 10 version 1809 (build 17763) or later.", "Codex Co²");
            return 1;
        }
        // A browser activation has its own confirmation window. An existing
        // sharing manager stays attached to its Desktop and keeps its rooms.
        if (args.FirstOrDefault() == "--import")
            return args.Length == 2 ? ReceiveImport(args[1]) : 1;
        using var instance = new Mutex(true, "Local\\CodexCo2.Manager", out var first);
        if (!first) { MessageBox.Show("Codex Co² is already running. Open it from the notification area.", "Codex Co²"); return 0; }
        try { Application.Run(new ManagerWindow()); return 0; }
        catch { MessageBox.Show("Codex Co² could not start. Reinstall the complete package and check your private data folder permissions.", "Codex Co²"); return 1; }
    }

    internal static ProcessStartInfo NodeHelper(string resources, params string[] arguments)
    {
        var binaries = Path.Combine(resources, "runtime");
        var start = new ProcessStartInfo(Path.Combine(binaries, "node.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8, WorkingDirectory = resources
        };
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        start.Environment.Clear();
        foreach (var name in new[] { "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "COMSPEC", "USERNAME", "HOMEDRIVE", "HOMEPATH", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PLUGIN_CACHE_DIR" })
        {
            var value = Environment.GetEnvironmentVariable(name);
            if (!string.IsNullOrEmpty(value)) start.Environment[name] = value;
        }
        start.Environment["PATH"] = binaries + ";" + Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "System32");
        start.Environment["CO2_PLATFORM_BRIDGE"] = Environment.ProcessPath!;
        return start;
    }

    private static int ReceiveImport(string link)
    {
        // Windows Shell adds a slash to a host-only URI before passing it to the registered handler.
        if (link.Length > 2048 || !(link.StartsWith("codex-co2://import?", StringComparison.Ordinal)
            || link.StartsWith("codex-co2://import/?", StringComparison.Ordinal))) return 1;
        var runtime = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Codex Co2", ".coop");
        var resources = Path.Combine(AppContext.BaseDirectory, "resources");
        Dictionary<string, string> Request(string action)
        {
            var start = NodeHelper(resources, Path.Combine(resources, "service", "bin", "receiver-import.mjs"), action, runtime);
            using var job = new JobScope();
            using var process = Process.Start(start) ?? throw new IOException("Could not start import helper");
            job.Assign(process);
            process.ErrorDataReceived += (_, _) => { }; process.BeginErrorReadLine();
            var output = process.StandardOutput.ReadToEndAsync();
            process.StandardInput.Write(link); process.StandardInput.Close();
            process.WaitForExit();
            return JsonSerializer.Deserialize<Dictionary<string, string>>(output.GetAwaiter().GetResult())
                ?? throw new IOException("Empty import helper response");
        }
        try
        {
            var preview = Request("inspect");
            if (!preview.TryGetValue("origin", out var origin))
            {
                MessageBox.Show("无法读取会话导入链接。", "Codex Co²"); return 1;
            }
            if (MessageBox.Show($"将来自 {origin} 的提问和回复导入新会话。Co² 会将可下载的附件保存到本机，并在 Codex 中打开会话。", "导入到我的 Codex",
                MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return 0;
            PlatformBridge.SecureDirectory(runtime);
            var reply = Request("import");
            if (!reply.TryGetValue("threadId", out var value) || !Guid.TryParseExact(value, "D", out var id))
            {
                MessageBox.Show(reply.GetValueOrDefault("error", "导入未完成，请检查本机 Codex 是否正在运行。"), "Codex Co²"); return 1;
            }
            var summary = reply.GetValueOrDefault("attachmentSummary", "");
            try { Process.Start(new ProcessStartInfo("codex://threads/" + id.ToString("D")) { UseShellExecute = true }); }
            catch { MessageBox.Show(("会话已导入，无法打开 Codex。 " + summary).TrimEnd(), "Codex Co²"); return 1; }
            if (summary.Length > 0)
            {
                try { ShowAttachmentSummary(summary); }
                catch { MessageBox.Show(summary, "会话已导入到 Codex"); }
            }
            return 0;
        }
        catch { MessageBox.Show("无法完成会话导入。请检查本机 Co² 和 Codex 是否可用。", "Codex Co²"); return 1; }
    }

    private static void ShowAttachmentSummary(string summary)
    {
        // The protocol handler has no manager window. Keep its tray notification
        // alive briefly while the imported chat opens in the foreground.
        using var context = new ApplicationContext();
        using var tray = new NotifyIcon { Icon = SystemIcons.Information, Text = "Codex Co²", Visible = true };
        using var timeout = new System.Windows.Forms.Timer { Interval = 8000 };
        timeout.Tick += (_, _) => context.ExitThread();
        tray.BalloonTipClosed += (_, _) => context.ExitThread();
        tray.BalloonTipClicked += (_, _) => context.ExitThread();
        tray.ShowBalloonTip(6000, "会话已导入到 Codex", summary, ToolTipIcon.Info);
        timeout.Start();
        Application.Run(context);
    }
}

internal sealed class ManagerWindow : Form
{
    private readonly WebView2 view = new() { Dock = DockStyle.Fill };
    private readonly Label status = new() { Dock = DockStyle.Bottom, Height = 25, TextAlign = ContentAlignment.MiddleLeft, Padding = new Padding(14, 0, 0, 0) };
    private readonly TableLayoutPanel startup = new() { Dock = DockStyle.Fill, BackColor = SystemColors.Window,
        ColumnCount = 1, RowCount = 4, Padding = new Padding(24) };
    private readonly Label startupMessage = new() { AutoSize = true, Anchor = AnchorStyles.None,
        TextAlign = ContentAlignment.MiddleCenter, MaximumSize = new Size(660, 0), ForeColor = SystemColors.WindowText };
    private readonly Button startupRetry = new() { Text = "重试连接", AutoSize = true, Anchor = AnchorStyles.None,
        Margin = new Padding(0, 12, 0, 0), Visible = false };
    private readonly NotifyIcon tray;
    private readonly JobScope job = new();
    private readonly string resources = Path.Combine(AppContext.BaseDirectory, "resources");
    private readonly string runtime;
    private readonly string webSession;
    private readonly Dictionary<string, string> announced = new();
    private readonly JsonElement manifest;
    private readonly WindowsUpdates updates;
    private readonly System.Windows.Forms.Timer updateTimer = new() { Interval = 60 * 60 * 1000 };
    private DateTimeOffset? savedLastChecked;
    private bool starDismissed;
    private bool stoppingForUpdate;
    private bool updateStoppedService;
    private bool serviceStoppedConfirmed;
    private TaskCompletionSource<bool>? updateShutdown;
    private Process? helper;
    private Uri? owner;
    private Uri? manager;
    private int commandId;
    private int? diagnosticsRequestId;
    private int? diagnosticsCommandId;
    private int rooms;
    private bool quitting;
    private string language = "zh-CN";
    private string? notificationAttention;

    public ManagerWindow()
    {
        runtime = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Codex Co2", ".coop");
        PlatformBridge.SecureDirectory(runtime);
        webSession = Path.Combine(runtime, "webview-session-" + Guid.NewGuid().ToString("N"));
        PlatformBridge.SecureDirectory(webSession);
        using (var doc = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(resources, "manifest.json")))) manifest = doc.RootElement.Clone();
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(runtime, "windows-settings.json")));
            var saved = doc.RootElement.TryGetProperty("language", out var preference) ? preference.GetString() : null;
            if (saved is "zh-CN" or "zh-TW" or "en") language = saved;
            if (doc.RootElement.TryGetProperty("lastChecked", out var checkedAt) && checkedAt.ValueKind == JsonValueKind.String
                && checkedAt.TryGetDateTimeOffset(out var date)) savedLastChecked = date;
            starDismissed = doc.RootElement.TryGetProperty("starDismissed", out var dismissed) && dismissed.ValueKind == JsonValueKind.True;
        }
        catch { /* A missing preference is normal; never inspect Desktop settings. */ }
        updates = new WindowsUpdates(UpdateConfigured(), InstalledForCurrentUser(), savedLastChecked,
            CreateUpdateDirectory, RunUpdateWorker, PrepareUpdateInstallation, LaunchUpdateInstaller);
        updates.Changed = () =>
        {
            if (updates.Phase is "idle" or "error" or "upToDate") stoppingForUpdate = false;
            if ((updates.Phase is "idle" or "error") && updateStoppedService && helper is null)
                ShowStartupFailure("更新未完成，请重试连接本地助手。");
            if (savedLastChecked != updates.LastChecked) SaveSettings();
            _ = PublishUpdates();
        };
        updateTimer.Tick += async (_, _) => await updates.CheckAsync();
        Text = "Codex Co²"; Size = new Size(1200, 820); MinimumSize = new Size(900, 640); StartPosition = FormStartPosition.CenterScreen;
        Icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath!) ?? SystemIcons.Application;
        startup.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
        startup.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        startup.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        startup.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
        startup.Controls.Add(startupMessage, 0, 1);
        startup.Controls.Add(startupRetry, 0, 2);
        startupRetry.Click += async (_, _) => await ReconnectAsync();
        Controls.Add(startup); Controls.Add(view); Controls.Add(status);
        status.TextChanged += (_, _) => startupMessage.Text = status.Text;
        var menu = new MenuStrip();
        var appMenu = new ToolStripMenuItem("Codex Co²");
        appMenu.DropDownItems.Add("About / 关于", null, async (_, _) => await ShowAboutAsync());
        appMenu.DropDownItems.Add("Settings / 设置", null, async (_, _) => await Script("window.showCo2Settings?.()"));
        appMenu.DropDownItems.Add("Check for updates / 检查更新", null, async (_, _) => await CheckUpdatesAsync());
        appMenu.DropDownItems.Add(new ToolStripSeparator());
        appMenu.DropDownItems.Add("Quit / 退出", null, async (_, _) => await QuitAsync());
        menu.Items.Add(appMenu); MainMenuStrip = menu; Controls.Add(menu);
        var context = new ContextMenuStrip();
        context.Items.Add("Show manager / 显示管理窗口", null, (_, _) => ShowManager());
        context.Items.Add("Connect current Codex / 连接当前 Codex", null, async (_, _) => await ReconnectAsync());
        context.Items.Add("Open Codex / 打开 Codex", null, (_, _) => OpenCodex());
        context.Items.Add("Stop all sharing / 停止全部共享", null, async (_, _) => await Send("revoke-all"));
        context.Items.Add(new ToolStripSeparator());
        context.Items.Add("Quit / 退出", null, async (_, _) => await QuitAsync());
        tray = new NotifyIcon { Icon = Icon, Text = "Codex Co²", Visible = true, ContextMenuStrip = context };
        tray.DoubleClick += (_, _) => ShowManager();
        tray.BalloonTipClicked += async (_, _) => { ShowManager(); if (notificationAttention is not null) await Script("window.openCo2Attention?.(" + JsonSerializer.Serialize(notificationAttention) + ")"); };
        FormClosing += (_, e) => { if (!quitting && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); } };
        FormClosed += (_, _) => Cleanup();
        Shown += async (_, _) => { updateTimer.Start(); _ = updates.CheckAsync(); await InitializeAsync(); };
        status.Text = "正在启动本地管理…";
    }

    private async Task InitializeAsync()
    {
        try
        {
            var environment = await CoreWebView2Environment.CreateAsync(null, webSession);
            await view.EnsureCoreWebView2Async(environment);
            var browser = view.CoreWebView2;
            browser.Settings.AreDevToolsEnabled = false;
            browser.Settings.AreDefaultContextMenusEnabled = false;
            browser.Settings.IsStatusBarEnabled = false;
            browser.Settings.IsPasswordAutosaveEnabled = false;
            browser.Settings.IsGeneralAutofillEnabled = false;
            browser.Settings.IsBuiltInErrorPageEnabled = false;
            browser.NavigationStarting += (_, e) => { if (!Policy.SameOrigin(owner, e.Uri)) e.Cancel = true; };
            browser.FrameNavigationStarting += (_, e) => e.Cancel = true;
            browser.NewWindowRequested += (_, e) => { e.Handled = true; };
            browser.DownloadStarting += (_, e) => e.Cancel = true;
            browser.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
            browser.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            browser.WebResourceRequested += (_, e) =>
            {
                if (!Policy.SameOrigin(owner, e.Request.Uri))
                    e.Response = environment.CreateWebResourceResponse(new MemoryStream(), 403, "Blocked", "Content-Type: text/plain");
            };
            browser.WebMessageReceived += async (_, e) => await ReceiveWebMessage(e);
            browser.NavigationCompleted += async (_, e) =>
            {
                if (owner is null) return;
                if (!e.IsSuccess)
                {
                    ShowStartupFailure("无法加载本地管理页。");
                    return;
                }
                if (!Policy.SameOrigin(owner, view.Source?.AbsoluteUri)) return;
                status.Text = "本地管理就绪 · " + rooms + " 条共享";
                startup.Hide();
                await Script("window.setCo2SuggestedName?.(" + JsonSerializer.Serialize(Environment.UserName) + ")");
                await PublishUpdates();
            };
            StartHelper();
        }
        catch (WebView2RuntimeNotFoundException)
        {
            status.Text = "需要 Microsoft Edge WebView2 Runtime。安装后重新打开 Co²。";
            if (MessageBox.Show("Install Microsoft Edge WebView2 Runtime from Microsoft's official website, then reopen Codex Co²?", "WebView2 Runtime required", MessageBoxButtons.OKCancel) == DialogResult.OK)
                Process.Start(new ProcessStartInfo("https://developer.microsoft.com/en-us/microsoft-edge/webview2/") { UseShellExecute = true });
        }
        catch { status.Text = "无法初始化管理窗口。请重新安装完整应用包。"; }
    }

    private void ShowStartupFailure(string message)
    {
        status.Text = message;
        startup.Show();
        startupRetry.Show();
    }

    private async Task ReconnectAsync()
    {
        if (quitting || stoppingForUpdate || view.CoreWebView2 is null) return;
        startupRetry.Hide();
        if (helper is null || helper.HasExited) StartHelper();
        else if (startup.Visible && owner is not null)
        {
            status.Text = "正在加载本地管理页…";
            view.CoreWebView2.Navigate(owner.AbsoluteUri);
        }
        else await Send("connect-current");
    }

    private void StartHelper()
    {
        if (quitting || stoppingForUpdate || helper is { HasExited: false }) return;
        updateStoppedService = false;
        serviceStoppedConfirmed = false;
        owner = null; rooms = 0; announced.Clear();
        startup.Show();
        startupRetry.Hide();
        var binaries = Path.Combine(resources, "runtime");
        var service = Path.Combine(resources, "service");
        var start = Program.NodeHelper(resources, Path.Combine(service, "bin", "desktop-service.mjs"), "--resource-root", service,
            "--runtime-dir", runtime, "--attach", "--parent-ready", "--cloudflared", Path.Combine(binaries, "cloudflared.exe"));
        foreach (var field in new[] { ("CO2_DIAGNOSTICS_VERSION", "version"), ("CO2_DIAGNOSTICS_BUILD", "build"), ("CO2_DIAGNOSTICS_CHANNEL", "channel") })
            if (manifest.TryGetProperty(field.Item2, out var value) && value.ValueKind == JsonValueKind.String)
                start.Environment[field.Item1] = value.GetString();
        try
        {
            var process = Process.Start(start) ?? throw new IOException("Could not start bundled helper");
            helper = process; job.Assign(process);
            // The service performs no runtime work or child creation until
            // containment succeeds and this exact private handshake arrives.
            process.StandardInput.Write("CO2_PARENT_READY\n"); process.StandardInput.Flush();
            process.ErrorDataReceived += (_, _) => { }; process.BeginErrorReadLine();
            _ = ReadHelperAsync(process);
            status.Text = "正在加载本地管理页…";
        }
        catch { helper = null; ShowStartupFailure("无法启动内置助手。"); }
    }

    private async Task ReadHelperAsync(Process process)
    {
        string? startupError = null;
        try
        {
            var pending = new StringBuilder(); var chunk = new char[4096];
            // Keep draining during graceful shutdown. A queued status message
            // must not cause an early kill before the helper revokes shares.
            while (helper == process)
            {
                var count = await process.StandardOutput.ReadAsync(chunk.AsMemory());
                if (count == 0) break;
                pending.Append(chunk, 0, count);
                if (pending.Length > 131072) throw new IOException("Invalid helper response size");
                int end;
                while ((end = pending.ToString().IndexOf('\n')) >= 0)
                {
                    var line = pending.ToString(0, end); pending.Remove(0, end + 1);
                    using var doc = JsonDocument.Parse(line);
                    var message = doc.RootElement;
                    if (owner is null && message.TryGetProperty("type", out var type) && type.GetString() == "error"
                        && message.TryGetProperty("message", out var detail) && detail.ValueKind == JsonValueKind.String)
                        startupError = detail.GetString();
                    await ReceiveHelper(message);
                }
            }
        }
        catch { }
        finally
        {
            if (helper == process)
            {
                var graceful = false;
                if (serviceStoppedConfirmed)
                {
                    try
                    {
                        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                        await process.WaitForExitAsync(timeout.Token);
                        graceful = process.ExitCode == 0;
                    }
                    catch { }
                }
                await FinishDiagnostics(false);
                owner = null; announced.Clear();
                try { if (!process.HasExited) process.Kill(true); } catch { }
                helper = null;
                updateShutdown?.TrySetResult(graceful);
                if (!quitting && !stoppingForUpdate)
                {
                    ShowStartupFailure(updateStoppedService ? "更新未完成，请重试连接本地助手。" : startupError ?? "助手已停止。");
                }
            }
            process.Dispose();
        }
    }

    private async Task ReceiveHelper(JsonElement message)
    {
        if (!message.TryGetProperty("type", out var type)) return;
        if ((type.GetString() is "result" or "error") && diagnosticsCommandId.HasValue
            && message.TryGetProperty("id", out var command) && command.TryGetInt32(out var receivedId) && receivedId == diagnosticsCommandId)
        {
            if (type.GetString() != "result" || !message.TryGetProperty("command", out var name) || name.GetString() != "collect-diagnostics"
                || !message.TryGetProperty("fileName", out var fileName) || fileName.ValueKind != JsonValueKind.String
                || !Policy.DiagnosticsFile(fileName.GetString(), runtime, out var file))
            { await FinishDiagnostics(false); return; }
            var revealed = false;
            try
            {
                using var explorer = Process.Start(new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"))
                    { UseShellExecute = false, Arguments = "/select,\"" + file + "\"" });
                revealed = explorer is not null;
            }
            catch { }
            var count = message.TryGetProperty("eventCount", out var events) && events.TryGetInt32(out var eventCount) && eventCount is >= 0 and <= 500
                ? (int?)eventCount : null;
            await FinishDiagnostics(true, fileName.GetString(), count, revealed); return;
        }
        switch (type.GetString())
        {
            case "stopped":
                serviceStoppedConfirmed = true;
                break;
            case "resource":
                // Opening Desktop is brokered by this parent, outside the
                // helper's kill-on-close job. Only fixed native URI shapes
                // are accepted; the helper cannot supply an arbitrary URL.
                if (message.TryGetProperty("kind", out var kind))
                {
                    if (kind.GetString() == "desktop-open") OpenCodex();
                    else if (kind.GetString() == "desktop-link" && message.TryGetProperty("uri", out var link)
                        && link.ValueKind == JsonValueKind.String && Policy.DesktopBridgeLink(link.GetString(), runtime, out var desktopLink))
                        OpenCodexUri(desktopLink!.AbsoluteUri);
                    else if (kind.GetString() == "desktop-thread" && message.TryGetProperty("threadId", out var thread)
                        && Guid.TryParseExact(thread.GetString(), "D", out var id)) OpenCodex(id);
                }
                break;
            case "ready":
                if (Policy.ManagerUrl(message.GetProperty("ownerUrl").GetString(), out var url))
                {
                    owner = manager = url;
                    await InstallBridge();
                    view.CoreWebView2.Navigate(url!.AbsoluteUri);
                    await Send("account");
                }
                break;
            case "status":
                rooms = message.TryGetProperty("rooms", out var count) && count.TryGetInt32(out var n) ? n : 0;
                if (!startup.Visible) status.Text = "本地管理就绪 · " + rooms + " 条共享";
                tray.Text = rooms > 0 ? "Codex Co² · " + rooms + " shares" : "Codex Co²";
                if (message.TryGetProperty("attention", out var items) && items.ValueKind == JsonValueKind.Array)
                {
                    var current = new HashSet<string>();
                    foreach (var item in items.EnumerateArray())
                    {
                        if (!item.TryGetProperty("id", out var key) || key.ValueKind != JsonValueKind.String
                            || !item.TryGetProperty("members", out var members) || members.ValueKind != JsonValueKind.Array) continue;
                        var id = key.GetString()!; if (id.Length > 200) continue;
                        current.Add(id); var fingerprint = members.GetRawText();
                        if (!announced.TryGetValue(id, out var before) || before != fingerprint)
                        {
                            announced[id] = fingerprint; notificationAttention = id;
                            tray.ShowBalloonTip(5000, "Codex Co²", "共享会话有事项待处理。工具审批仍需在官方 Codex 中处理。", ToolTipIcon.Info);
                        }
                    }
                    foreach (var gone in announced.Keys.Where(id => !current.Contains(id)).ToArray()) announced.Remove(gone);
                }
                break;
            case "error":
                status.Text = message.TryGetProperty("message", out var error) ? error.GetString() : "操作未完成，请检查 Codex 和网络。";
                break;
        }
    }

    private object AppInfo() => new { name = "Codex Co²", version = manifest.GetProperty("version").GetString(), build = manifest.GetProperty("build").GetString(), channel = manifest.GetProperty("channel").GetString(), canUpdate = updates.CanInstall, canCheckUpdates = updates.Configured, starDismissed };
    private bool UpdateConfigured()
    {
        try
        {
            var configuration = manifest.GetProperty("updater");
            return configuration.GetProperty("automatic").ValueKind == JsonValueKind.False
                && configuration.GetProperty("interval").GetInt32() == 86400
                && configuration.GetProperty("feedURL").GetString() is { } feed
                && Uri.TryCreate(feed, UriKind.Absolute, out var url) && url.Scheme == "https"
                && url.UserInfo.Length == 0 && url.Fragment.Length == 0
                && Convert.FromBase64String(configuration.GetProperty("publicKey").GetString() ?? "").Length == 32;
        }
        catch { return false; }
    }
    private static bool InstalledForCurrentUser()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexCo2");
            var expected = Path.Combine(AppContext.BaseDirectory, "Uninstall.exe");
            return File.Exists(expected) && string.Equals(key?.GetValue("UninstallString") as string,
                "\"" + expected + "\"", StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }
    private string CreateUpdateDirectory()
    {
        var directory = Path.Combine(runtime, "updates", Guid.NewGuid().ToString("N"));
        PlatformBridge.SecureDirectory(directory); return directory;
    }
    private void SaveSettings()
    {
        var temporary = Path.Combine(runtime, "windows-settings-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            PlatformBridge.WritePrivateFile(temporary, Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { language, starDismissed, lastChecked = updates.LastChecked })));
            File.Move(temporary, Path.Combine(runtime, "windows-settings.json"), true);
            savedLastChecked = updates.LastChecked;
        }
        catch { /* Updating remains available when a preference cannot be saved. */ }
        finally { try { File.Delete(temporary); } catch { } }
    }
    private Task PublishUpdates() => Script("{const info=" + JsonSerializer.Serialize(AppInfo())
        + ",state=" + JsonSerializer.Serialize(updates.State)
        + ";window.co2AppInfo=info;window.co2UpdateState=state;window.receiveCo2AppInfo?.(info);window.receiveCo2UpdateState?.(state);}");
    private async Task ShowAboutAsync()
    {
        ShowManager();
        if (view.CoreWebView2 is not null && Policy.SameOrigin(manager, view.Source?.AbsoluteUri))
        { startup.Hide(); await Script("window.showCo2About?.()"); await updates.CheckAsync(); }
        else MessageBox.Show($"Codex Co² {manifest.GetProperty("version").GetString()} (Build {manifest.GetProperty("build").GetString()})\n\n{updates.NativeMessage}", "Codex Co²");
    }
    private async Task CheckUpdatesAsync()
    {
        await updates.CheckAsync(true);
        if (view.CoreWebView2 is not null && Policy.SameOrigin(manager, view.Source?.AbsoluteUri)) { await ShowAboutAsync(); return; }
        if (updates.HasCandidate && updates.CanInstall)
        {
            if (MessageBox.Show(updates.NativeMessage + "\n立即更新并重新打开 Co²？", "Codex Co²", MessageBoxButtons.YesNo) == DialogResult.Yes)
                await updates.InstallAsync();
        }
        else MessageBox.Show(updates.NativeMessage, "Codex Co²");
    }
    private async Task<UpdateResult> RunUpdateWorker(string action, string directory, Action<string, double?> state, CancellationToken cancellation)
    {
        var start = Program.NodeHelper(resources, Path.Combine(resources, "service", "bin", "windows-updater.mjs"), action, directory);
        using var workerJob = new JobScope();
        using var process = Process.Start(start) ?? throw new IOException("Could not start update worker");
        workerJob.Assign(process);
        process.StandardInput.Close();
        process.ErrorDataReceived += (_, _) => { }; process.BeginErrorReadLine();
        using var cancelled = cancellation.Register(() => { try { if (!process.HasExited) process.Kill(true); } catch { } });
        UpdateResult? result = null;
        var records = 0;
        while (await process.StandardOutput.ReadLineAsync(cancellation) is { } line)
        {
            if (line.Length > 8192 || ++records > 100000) throw new IOException("Invalid update response size");
            using var document = JsonDocument.Parse(line); var value = document.RootElement;
            switch (value.GetProperty("type").GetString())
            {
                case "state":
                    var phase = value.GetProperty("phase").GetString();
                    if (phase is not ("checking" or "downloading" or "extracting")) throw new IOException("Invalid update phase");
                    double? progress = value.TryGetProperty("progress", out var fraction) && fraction.TryGetDouble(out var n) && double.IsFinite(n) && n >= 0 && n <= 1 ? n : null;
                    state(phase, progress); break;
                case "result":
                    if (result is not null) throw new IOException("Duplicate update result");
                    var raw = value.GetProperty("candidate"); UpdateCandidate? candidate = null;
                    if (raw.ValueKind != JsonValueKind.Null)
                    {
                        var version = raw.GetProperty("version").GetString()!;
                        var build = raw.GetProperty("build").GetString()!;
                        var channel = raw.GetProperty("channel").GetString()!;
                        if (version.Length > 64 || build.Length > 20 || channel.Length > 32 || version.Any(char.IsControl) || build.Any(char.IsControl) || channel.Any(char.IsControl)) throw new IOException("Invalid update candidate");
                        candidate = new UpdateCandidate(version, build, channel);
                    }
                    result = new UpdateResult(candidate, value.TryGetProperty("fileName", out var file) ? file.GetString() : null,
                        value.TryGetProperty("sha256", out var hash) ? hash.GetString() : null);
                    break;
                case "error" when value.TryGetProperty("code", out var code) && code.ValueKind == JsonValueKind.String
                    && code.GetString() == "WINDOWS_UPDATE_UNSUPPORTED":
                    throw new UnsupportedUpdateException();
                default: throw new IOException("Update worker failed");
            }
        }
        await process.WaitForExitAsync(cancellation);
        if (process.ExitCode != 0 || result is null) throw new IOException("Update worker failed");
        return result;
    }
    private async Task<bool> PrepareUpdateInstallation(CancellationToken cancellation)
    {
        if (quitting) return false;
        if (rooms > 0 && MessageBox.Show("更新会暂时停止共享。开启共享恢复记录时，已获准的访客可用原浏览器和有效内网链接返回。公网临时链接需要重新分享。\n\n结束共享并更新？", "Codex Co²", MessageBoxButtons.OKCancel) != DialogResult.OK)
            throw new OperationCanceledException(cancellation);
        cancellation.ThrowIfCancellationRequested();
        updateStoppedService = true;
        stoppingForUpdate = true;
        var process = helper;
        if (process is null) return true;
        updateShutdown = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            await Send("shutdown");
            var success = await updateShutdown.Task.WaitAsync(TimeSpan.FromSeconds(12), cancellation);
            if (!success) stoppingForUpdate = false;
            return success;
        }
        catch { stoppingForUpdate = false; throw; }
        finally { updateShutdown = null; }
    }
    private void LaunchUpdateInstaller(string file)
    {
        if (quitting) throw new IOException("Application is exiting");
        // NSIS requires /D last and unquoted, even for paths with spaces.
        // This child is deliberately outside the service's kill-on-close job.
        var start = new ProcessStartInfo(file) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(file)!,
            Arguments = "/S /CO2UPDATE /D=" + Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory) };
        using var installer = Process.Start(start) ?? throw new IOException("Could not start update installer");
        quitting = true; Close();
    }
    private async Task InstallBridge()
    {
        var origin = manager!.GetLeftPart(UriPartial.Authority);
        var script = "(() => { if (window !== window.top || location.origin !== " + JsonSerializer.Serialize(origin) + ") return; "
            + "const post=(channel,body)=>window.chrome.webview.postMessage({channel,body}); "
            + "window.webkit={messageHandlers:{copyInvite:{postMessage:body=>post('copyInvite',body)},languagePreference:{postMessage:body=>post('languagePreference',body)},appUpdates:{postMessage:body=>post('appUpdates',body)},diagnosticLogs:{postMessage:body=>post('diagnosticLogs',body)}}}; "
            + "window.co2Language=" + JsonSerializer.Serialize(language) + ";window.co2AppInfo=" + JsonSerializer.Serialize(AppInfo()) + ";"
            + "window.co2UpdateState=" + JsonSerializer.Serialize(updates.State) + "; })();";
        await view.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(script);
    }
    private async Task ReceiveWebMessage(CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!Policy.SameOrigin(manager, e.Source) || !Policy.SameOrigin(manager, view.Source?.AbsoluteUri)) return;
        try
        {
            if (e.WebMessageAsJson.Length > 8192) return;
            using var doc = JsonDocument.Parse(e.WebMessageAsJson); var request = doc.RootElement;
            if (request.ValueKind != JsonValueKind.Object || request.EnumerateObject().Count() != 2
                || !request.TryGetProperty("channel", out var channel) || !request.TryGetProperty("body", out var body)) return;
            if (channel.GetString() == "copyInvite" && Policy.SameOrigin(owner, e.Source))
            {
                var ok = Policy.CopyRequest(body, out var id, out var link);
                if (ok) { try { Clipboard.SetText(link); } catch { ok = false; } }
                if (id.Length > 0 && id.Length <= 64)
                    await Script("window.co2InviteCopyResult?.(" + JsonSerializer.Serialize(new { requestId = id, ok }) + ")");
            }
            else if (channel.GetString() == "diagnosticLogs" && Policy.SameOrigin(owner, e.Source) && Policy.DiagnosticsRequest(body, out var requestId))
            {
                if (diagnosticsRequestId.HasValue) return;
                diagnosticsRequestId = requestId;
                if (helper is null || helper.HasExited) { await FinishDiagnostics(false); return; }
                diagnosticsCommandId = commandId + 1;
                var expected = diagnosticsCommandId;
                await Send("collect-diagnostics");
                _ = ExpireDiagnostics(expected);
            }
            else if (channel.GetString() == "languagePreference" && body.ValueKind == JsonValueKind.String && body.GetString() is "zh-CN" or "zh-TW" or "en")
            {
                language = body.GetString()!;
                SaveSettings();
            }
            else if (channel.GetString() == "appUpdates" && Policy.UpdateAction(body) is { } action)
            {
                switch (action)
                {
                    case "info": await PublishUpdates(); await updates.CheckAsync(); break;
                    case "check": await updates.CheckAsync(true); break;
                    case "install": await updates.InstallAsync(); break;
                    case "cancel": updates.Cancel(); break;
                    case "dismissStar": starDismissed = true; SaveSettings(); await PublishUpdates(); break;
                    case "openLink": OpenProject(body.GetProperty("link").GetString()); break;
                }
            }
        }
        catch { /* Untrusted/malformed bridge payloads have no native effect. */ }
    }
    private async Task Script(string code)
    {
        if (view.CoreWebView2 is not null && Policy.SameOrigin(manager, view.Source?.AbsoluteUri))
            try { await view.CoreWebView2.ExecuteScriptAsync(code); } catch { }
    }
    private static void OpenProject(string? link)
    {
        if (Policy.ProjectLink(link) is not { } url) return;
        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
    }
    private async Task FinishDiagnostics(bool ok, string? fileName = null, int? eventCount = null, bool revealed = false)
    {
        if (diagnosticsRequestId is not { } requestId) return;
        diagnosticsRequestId = diagnosticsCommandId = null;
        await Script("window.co2DiagnosticsResult?.(" + JsonSerializer.Serialize(new { requestId, ok, fileName, eventCount, revealed }) + ")");
    }
    private async Task ExpireDiagnostics(int? expected)
    {
        await Task.Delay(TimeSpan.FromSeconds(30));
        if (!IsDisposed && diagnosticsCommandId == expected) await FinishDiagnostics(false);
    }
    private void OpenCodex(Guid? thread = null) =>
        OpenCodexUri(thread.HasValue ? "codex://threads/" + thread.Value.ToString("D") : "codex://");
    private void OpenCodexUri(string uri)
    {
        try { Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true }); }
        catch { status.Text = "无法打开官方 Codex，请确认它已安装并正在运行。"; }
    }
    private async Task Send(string type)
    {
        if (helper is null || helper.HasExited) { status.Text = "助手未连接，请从通知区域重新连接。"; return; }
        try { await helper.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { type, id = ++commandId })); await helper.StandardInput.FlushAsync(); }
        catch { status.Text = "助手连接已停止。"; await FinishDiagnostics(false); }
    }
    private void ShowManager() { Show(); WindowState = FormWindowState.Normal; Activate(); }
    private async Task QuitAsync()
    {
        if (quitting) return;
        if (updates.InstallationAuthorized) return;
        if (updates.Busy) { updates.Cancel(); status.Text = "更新正在取消，请稍后再次退出。"; return; }
        if (rooms > 0 && MessageBox.Show("退出将结束当前共享，原邀请不会自动恢复。继续退出？", "Codex Co²", MessageBoxButtons.OKCancel) != DialogResult.OK) return;
        quitting = true;
        var process = helper;
        await Send("shutdown");
        if (process is not null)
        {
            try { using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10)); await process.WaitForExitAsync(timeout.Token); } catch { }
        }
        Close();
    }
    private void Cleanup()
    {
        quitting = true; owner = null;
        updateTimer.Stop(); updateTimer.Dispose(); updates.Cancel();
        try { helper?.StandardInput.Close(); } catch { }
        job.Dispose(); tray.Visible = false; tray.Dispose(); view.Dispose();
        try { Directory.Delete(webSession, true); } catch { /* Private session cache remains under ignored .coop only. */ }
    }
}

// All processes created by our helper belong to this private job. Closing the
// native window process cannot leave a cloudflared child serving old shares.
internal sealed class JobScope : IDisposable
{
    private IntPtr handle;
    public JobScope()
    {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new IOException("Could not create helper job");
        var info = new ExtendedLimits(); info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        var size = Marshal.SizeOf<ExtendedLimits>(); var ptr = Marshal.AllocHGlobal(size);
        try { Marshal.StructureToPtr(info, ptr, false); if (!SetInformationJobObject(handle, 9, ptr, (uint)size)) throw new IOException("Could not protect helper lifecycle"); }
        finally { Marshal.FreeHGlobal(ptr); }
    }
    public void Assign(Process process) { if (!AssignProcessToJobObject(handle, process.Handle)) { try { process.Kill(true); } catch { } throw new IOException("Could not contain helper process"); } }
    public void Dispose() { if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; } }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits { public long ProcessUserTimeLimit, JobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)] private struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimits { public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr CreateJobObject(IntPtr attributes, string? name);
    [DllImport("kernel32.dll")] private static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint size);
    [DllImport("kernel32.dll")] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr value);
}
