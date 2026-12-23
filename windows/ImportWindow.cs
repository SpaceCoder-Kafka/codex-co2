using System.Diagnostics;
using System.Text.Json;
using Microsoft.Win32;

namespace CodexCo2;

// The browser never receives the local catalog. This form owns a single
// private picker pipe, including the receipt used for navigation retries.
internal sealed class ImportWindow : Form
{
    private sealed record Target(string Id, string Name);
    private sealed record Reply(string Phase, string? Origin, Target[]? Targets, bool Changed,
        string? Error, string? Id, string? Name, string? ImportId, string? SessionId,
        string? Title, string? Workspace, string? AttachmentSummary, bool Opened, bool CanOpenHarness);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly string resources = Path.Combine(AppContext.BaseDirectory, "resources");
    private readonly string runtime = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Codex Co2", ".coop");
    private readonly Dictionary<string, string> translations = new();
    private readonly TextBox origin = new()
    {
        Dock = DockStyle.Fill, ReadOnly = true, Multiline = true, WordWrap = true,
        ScrollBars = ScrollBars.Vertical, BorderStyle = BorderStyle.None, TabStop = true
    };
    private readonly Label info = new() { UseMnemonic = false, Dock = DockStyle.Fill };
    private readonly ListBox choices = new() { Dock = DockStyle.Fill, IntegralHeight = false, DisplayMember = nameof(Target.Name) };
    private readonly Button confirm = new() { AutoSize = true, Enabled = false };
    private readonly Button refresh = new() { AutoSize = true, Enabled = false };
    private readonly Button openHarness = new() { AutoSize = true, Visible = false, Anchor = AnchorStyles.Left };
    private readonly Button cancel = new() { AutoSize = true };
    private readonly JobScope job = new();
    private readonly CancellationTokenSource lifetime = new();
    private Process? worker;
    private bool submitting;

    private string T(string key) => translations.GetValueOrDefault(key, key);

    public ImportWindow(string link)
    {
        PlatformBridge.SecureDirectory(runtime);
        string language = "zh-CN";
        try
        {
            using var preferences = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(runtime, "windows-settings.json")));
            var value = preferences.RootElement.GetProperty("language").GetString();
            if (value is "en" or "zh-TW" or "zh-CN") language = value;
        }
        catch { /* This shell can start before the first preference is saved. */ }
        using (var messages = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(resources, "service", "owner", "locales.json"))))
            translations = messages.RootElement.GetProperty(language).Deserialize<Dictionary<string, string>>() ?? new();

        Text = T("导入到其他Agent") + " · Codex Co²";
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = MinimizeBox = false;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(540, 416);
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(18), ColumnCount = 1, RowCount = 5 };
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 48));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        info.AutoSize = true;
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        origin.Font = new Font(Font, FontStyle.Bold);
        choices.AccessibleName = T("选择导入目标");
        var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft, Padding = new Padding(0, 8, 0, 0) };
        confirm.Text = T("导入"); refresh.Text = T("刷新列表"); cancel.Text = T("取消");
        buttons.Controls.AddRange(new Control[] { confirm, refresh, cancel });
        layout.Controls.Add(origin, 0, 0); layout.Controls.Add(info, 0, 1);
        openHarness.Text = T("打开 DeepSeek Harness");
        layout.Controls.Add(choices, 0, 2); layout.Controls.Add(openHarness, 0, 3); layout.Controls.Add(buttons, 0, 4);
        Controls.Add(layout);
        AcceptButton = confirm;
        CancelButton = cancel;
        cancel.Click += (_, _) => Close();
        refresh.Click += async (_, _) => await Request(new { action = "refresh" });
        openHarness.Click += async (_, _) =>
        {
            try { ActivateUri("dsh://open"); }
            catch
            {
                MessageBox.Show(this, T("无法打开 DeepSeek Harness，请手动打开后刷新列表。"), Text);
                return;
            }
            await Request(new { action = "waitForHarness" }, waiting: true);
        };
        confirm.Click += async (_, _) =>
        {
            if (choices.SelectedItem is Target target) await Request(new { action = "import", target = target.Id }, true);
        };
        FormClosing += (_, e) => { if (submitting && e.CloseReason == CloseReason.UserClosing) e.Cancel = true; };
        FormClosed += (_, _) =>
        {
            lifetime.Cancel();
            try { worker?.StandardInput.Close(); } catch { }
            worker?.Dispose(); job.Dispose(); lifetime.Dispose();
        };
        Shown += async (_, _) =>
        {
            try
            {
                var start = Program.NodeHelper(resources, Path.Combine(resources, "service", "bin", "receiver-import.mjs"), "picker", runtime);
                start.Environment["CO2_RECEIVER_LANGUAGE"] = language;
                start.Environment["CO2_RECEIVER_CLAUDE_APP"] = ClaudeDesktopInstalled() ? "1" : "0";
                worker = Process.Start(start) ?? throw new IOException();
                job.Assign(worker);
                worker.ErrorDataReceived += (_, _) => { };
                worker.BeginErrorReadLine();
                await Request(new { link });
                link = "";
            }
            catch { if (!IsDisposed) Fail("无法启动导入助手，请重新打开 Co² 后重试。"); }
        };
    }

    private static bool ClaudeDesktopInstalled()
    {
        try
        {
            using var protocol = Registry.ClassesRoot.OpenSubKey(@"claude\shell\open\command");
            if (protocol?.GetValue("") is string command && command.Contains("claude", StringComparison.OrdinalIgnoreCase)) return true;
            using var association = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\claude\UserChoice");
            if (association?.GetValue("ProgId") is string app && app.StartsWith("AppX", StringComparison.Ordinal))
            {
                using var handler = Registry.ClassesRoot.OpenSubKey(app + @"\shell\open");
                return handler is not null;
            }
        }
        catch { }
        return false;
    }

    private async Task<Reply> Exchange(object request)
    {
        if (worker is null || worker.HasExited) throw new IOException();
        await worker.StandardInput.WriteLineAsync(JsonSerializer.Serialize(request));
        await worker.StandardInput.FlushAsync();
        var line = await worker.StandardOutput.ReadLineAsync(lifetime.Token);
        if (line is null || line.Length > 32768) throw new IOException();
        return JsonSerializer.Deserialize<Reply>(line, Json) ?? throw new IOException();
    }

    private void Fail(string text)
    {
        submitting = false;
        MessageBox.Show(this, T(text), Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        Close();
    }

    private async Task Request(object request, bool importing = false, bool waiting = false)
    {
        submitting = importing;
        choices.Enabled = refresh.Enabled = confirm.Enabled = openHarness.Enabled = false;
        cancel.Enabled = !importing;
        info.Text = T(waiting ? "正在连接 DeepSeek Harness…" : importing ? "正在导入会话…" : "正在查找本机 Agent…");
        try
        {
            var result = await Exchange(request);
            if (IsDisposed) return;
            if (result.Phase == "choose" && result.Origin is not null && result.Targets is not null)
            {
                submitting = false;
                origin.Text = T("来自 {origin}").Replace("{origin}", result.Origin);
                info.Text = (result.Changed ? T("刚才选择的 Agent 已不可用，尚未领取会话。") + "\n" : "")
                    + T(result.Targets.Length == 0
                        ? "暂时没有可用的 Agent。请打开 Codex Desktop、配置好 Code 模式的 Claude Desktop，或启用 Co² 插件的 DeepSeek Harness，然后刷新。"
                        : "选择本机 Agent。确认后，Co² 会新建独立会话，保留提问、回复和可下载的附件。导入不会发送消息。");
                openHarness.Enabled = openHarness.Visible = result.CanOpenHarness;
                if (result.CanOpenHarness)
                    info.Text += "\n\n" + T(waiting
                        ? "DeepSeek Harness 尚未连接。请检查 Co² 插件是否已启用，按提示重启 Harness 后刷新列表。"
                        : "打开 DeepSeek Harness 并连接 Co² 插件后，即可选择它。");
                choices.DataSource = result.Targets;
                choices.Enabled = confirm.Enabled = result.Targets.Length > 0;
                cancel.Enabled = refresh.Enabled = true;
                if (choices.Enabled)
                {
                    choices.SelectedIndex = waiting ? Math.Max(0, Array.FindIndex(result.Targets, t => t.Id == "deepseek-harness")) : 0;
                    choices.Focus();
                }
                else refresh.Focus();
                return;
            }
            if (result.Phase == "saved" && result.Id is not null && result.Name is not null && result.SessionId is not null
                && Guid.TryParseExact(result.ImportId, "D", out _))
            {
                await Reveal(result);
                return;
            }
            Fail(result.Error switch
            {
                "invalid" => "无法读取会话导入链接。",
                "claim" => "无法取得会话内容。请返回访客网页，重新点击导入。",
                "notSubmitted" => "未能保存会话。请检查目标 Agent 和可用空间，返回访客网页重新导入。",
                _ => "无法确认是否已保存。请先在所选 Agent 中检查，以免重复导入。"
            });
        }
        catch
        {
            if (!IsDisposed) Fail(importing ? "无法确认是否已保存。请先在所选 Agent 中检查，以免重复导入。" : "无法启动导入助手，请重新打开 Co² 后重试。");
        }
    }

    private async Task Reveal(Reply receipt)
    {
        info.Text = T("正在打开会话…");
        while (!IsDisposed)
        {
            bool opened = false;
            try
            {
                var reply = await Exchange(new { action = "reveal" });
                if (reply.Opened && reply.SessionId == receipt.SessionId && reply.ImportId == receipt.ImportId && reply.Id == receipt.Id)
                {
                    if (receipt.Id == "codex") ActivateUri("codex://threads/" + Guid.ParseExact(receipt.SessionId!, "D").ToString("D"));
                    // The native plugin already selected the session. The public URI only focuses the app.
                    if (receipt.Id == "deepseek-harness") ActivateUri("dsh://open");
                    opened = true;
                }
            }
            catch { /* Keep the receipt even if the picker or Desktop has exited. */ }
            if (IsDisposed) return;
            if (opened)
            {
                if (!string.IsNullOrEmpty(receipt.AttachmentSummary))
                {
                    var title = T("会话已导入到 {name}。").Replace("{name}", receipt.Name);
                    using var tray = new NotifyIcon { Icon = SystemIcons.Information, Text = "Codex Co²", Visible = true };
                    try
                    {
                        tray.ShowBalloonTip(6000, title, receipt.AttachmentSummary, ToolTipIcon.Info);
                        Hide();
                        await Task.Delay(6500, lifetime.Token);
                    }
                    catch { if (!IsDisposed) MessageBox.Show(receipt.AttachmentSummary, title); }
                }
                submitting = false;
                Close();
                return;
            }
            var location = T("在 {name} 中查找「{title}」，或重试打开同一会话。").Replace("{name}", receipt.Name).Replace("{title}", receipt.Title);
            var caption = T("已保存到 {name}，未能确认打开。").Replace("{name}", receipt.Name);
            if (receipt.Id == "claude-code")
            {
                caption = T("已保存本地副本，Claude Desktop 尚未确认接收。");
                location = T("请在 Claude Desktop 的 Code 模式中输入 /resume，查找「{title}」，或重试打开同一会话。无需重复导入。")
                    .Replace("{title}", receipt.Title ?? receipt.SessionId);
            }
            if (receipt.Id == "deepseek-harness")
                location += "\n" + T("请在 DeepSeek Harness 的工作区 {workspace} 中查找。").Replace("{workspace}", "Co² · " + receipt.ImportId![..8]);
            location += "\n\n" + T("会话 ID") + "\n" + receipt.SessionId + "\n" + T("项目目录") + "\n" + receipt.Workspace;
            if (!string.IsNullOrEmpty(receipt.AttachmentSummary)) location += "\n\n" + receipt.AttachmentSummary;
            bool canRetry = worker is { HasExited: false };
            var choice = MessageBox.Show(this, location, caption,
                canRetry ? MessageBoxButtons.RetryCancel : MessageBoxButtons.OK, MessageBoxIcon.Information);
            if (!canRetry || choice != DialogResult.Retry) { submitting = false; Close(); return; }
        }
    }

    private static void ActivateUri(string uri) => Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true });
}
