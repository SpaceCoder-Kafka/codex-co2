import AppKit
import CoreFoundation
import WebKit
import UserNotifications

// A webpage can request a collection, never choose a filesystem path. Only a
// generated regular file inside this manager's private export directory opens.
struct DiagnosticLogPolicy {
    static func requestID(_ body: Any) -> Int? {
        guard let request = body as? [String: Any], Set(request.keys) == Set(["action", "requestId"]),
              request["action"] as? String == "collect", let number = request["requestId"] as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
              number.doubleValue >= 1, number.doubleValue <= 1_000_000_000,
              number.doubleValue.rounded() == number.doubleValue else { return nil }
        return number.intValue
    }
    static func file(_ name: String, runtime: String) -> URL? {
        guard name.range(of: #"\ACodex-Co2-diagnostics-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}\.json\z"#,
                         options: .regularExpression) != nil, runtime.hasPrefix("/") else { return nil }
        let directory = URL(fileURLWithPath: runtime, isDirectory: true)
            .appendingPathComponent("diagnostics/exports", isDirectory: true).standardizedFileURL
        guard directory.resolvingSymlinksInPath().path == directory.path else { return nil }
        let file = directory.appendingPathComponent(name, isDirectory: false).standardizedFileURL
        guard file.deletingLastPathComponent().path == directory.path,
              file.resolvingSymlinksInPath().path == file.path,
              let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
              values.isRegularFile == true, values.isSymbolicLink != true else { return nil }
        return file
    }
}

struct InvitationClipboard {
    static func isPrivateIPv4(_ host: String) -> Bool {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        let octets = parts.compactMap { Int($0) }
        guard octets.count == 4, zip(parts, octets).allSatisfy({ String($0.1) == $0.0 && (0...255).contains($0.1) }) else { return false }
        return octets[0] == 10 || (octets[0] == 172 && (16...31).contains(octets[1])) || (octets[0] == 192 && octets[1] == 168)
    }
    static func isLanName(_ host: String, port: Int) -> Bool {
        let labels = host.components(separatedBy: ".")
        var canonical = host
        if labels.count == 3 {
            guard labels[0].range(of: #"^v4-(?:0a[0-9a-f]{6}|ac1[0-9a-f]{5}|c0a8[0-9a-f]{4})$"#, options: .regularExpression) != nil,
                  labels[1].hasSuffix("-co2-\(port)") else { return false }
            canonical = labels.dropFirst().joined(separator: ".")
        }
        return canonical != "localhost.local" && canonical.range(of: #"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$"#, options: .regularExpression) != nil
    }
    static func isToken(_ raw: String) -> Bool {
        guard raw.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil,
              let bytes = Data(base64Encoded: raw.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "="), bytes.count == 32 else { return false }
        return bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "") == raw
    }
    static func accepts(_ raw: String) -> Bool {
        guard raw.utf8.count < 4096, !raw.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.union(.controlCharacters).contains($0) }),
              let url = URLComponents(string: raw), let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.query == nil, ["", "/"].contains(url.path),
              url.port == nil || (1...65535).contains(url.port!), let fragment = url.percentEncodedFragment else { return false }
        if url.scheme?.lowercased() == "http" {
            guard let port = url.port, (isPrivateIPv4(host) || isLanName(host, port: port)), url.percentEncodedHost == host else { return false }
        } else if url.scheme?.lowercased() != "https" { return false }
        var fields: [String: String] = [:]
        for field in fragment.split(separator: "&", omittingEmptySubsequences: false) {
            let pair = field.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard pair.count == 2, ["room", "invite", "scope", "k"].contains(String(pair[0])), fields[String(pair[0])] == nil else { return false }
            fields[String(pair[0])] = String(pair[1])
        }
        // Every current invitation carries its end-to-end key; a link without it cannot join.
        guard let room = fields["room"], room.range(of: "^[A-Za-z0-9_-]{8,128}$", options: .regularExpression) != nil,
              let invite = fields["invite"], isToken(invite), let key = fields["k"], isToken(key) else { return false }
        return fields["scope"].map { $0.range(of: "^[A-Za-z0-9_-]{1,128}$", options: .regularExpression) != nil } ?? true
    }
    static func copy(_ raw: String, to board: NSPasteboard = .general) -> Bool {
        guard accepts(raw) else { return false }
        board.clearContents()
        return board.setString(raw, forType: .string)
    }
    static func response(to body: Any, board: NSPasteboard = .general) -> [String: Any]? {
        guard let request = body as? [String: Any], let requestID = request["requestId"] as? String,
              requestID.utf8.count <= 64, requestID.range(of: "^copy-[1-9][0-9]*$", options: .regularExpression) != nil else { return nil }
        let validShape = Set(request.keys) == Set(["requestId", "url"])
        let ok = validShape && (request["url"] as? String).map { copy($0, to: board) } == true
        return ["requestId": requestID, "ok": ok]
    }
}

struct AttentionLedger {
    private var announced: [String: Set<String>] = [:]
    mutating func reconcile(_ current: [String: Set<String>], enabled: Bool) -> [String] {
        announced = announced.filter { current[$0.key] != nil }
        guard enabled else { return [] }
        var changed: [String] = []
        for (id, members) in current {
            if !members.subtracting(announced[id] ?? []).isEmpty { changed.append(id) }
            announced[id] = members
        }
        return changed
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKDownloadDelegate, WKUIDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var statusItem: NSStatusItem!
    var statusLabel: NSTextField!
    var helper: Process?
    var input: Pipe?
    var output: Pipe?
    var outputBuffer = Data()
    var ownerURL: URL?
    var managerOrigin: URL?
    var exiting = false
    var activeRooms: Int?
    var pendingAbout = false
    var helperStopWaiters: [(Bool) -> Void] = []
    var helperStopToken: UUID?
    var helperStopForce = false
    let backgroundRegistration = BackgroundRegistration()
    var activeRuntime: URL?
    var backgroundEnabled = true
    var usingManagedService = false
    var backgroundActive = false
    var backgroundMessage: String?
    var backgroundRegistrationError: [String: Any]?
    var backgroundEnablePendingRestart = false
    var backgroundSaveID: Int?
    var diagnosticRequestID: Int?
    var diagnosticCommandID: Int?
    var bridgeConnected = false
    var bridgeLaunchAttempts = 0
    var serviceStoppedConfirmed = false
    var serviceStopRequested = false
    var foregroundDaemon: Process?
    var managedStartAttempt: UUID?
    var managedStartupRequired = false
    var startupAttempt: UUID?
    var startupTimeout: TimeInterval = 30
    var startupFailure: String?
    var startupPanel: NSStackView?
    var startupExplanation: NSTextField?
    var startupRetry: NSButton?
    var changingRuntime = false
    private var pendingImportLink: String?
    private var importingLink = false
    private var previousImportStatus = ""
    let updates = AppUpdates()
    var sequence = 0
    var helperGeneration = 0
    var attention: [String: [String: Any]] = [:]
    var notificationLedger = AttentionLedger()
    var notificationsAllowed = false
    var requestingNotifications = false
    var requestedNotifications = false
    var pendingAttentionID: String?
    let attentionTitles = ["guest": "访客申请加入", "invite-recovery": "邀请恢复申请", "proposal": "协作消息待审批", "tool": "工具等待审批",
                           "unknown": "消息提交结果待核实", "offline": "共享连接中断", "connection": "公网入口不可用", "lan-connection": "内网入口不可用", "share-stopped": "共享已异常结束或到期"]
    var language = UserDefaults.standard.string(forKey: "interfaceLanguage").flatMap { ["zh-CN", "zh-TW", "en"].contains($0) ? $0 : nil } ?? "zh-CN"
    var statusSource = "正在启动本地管理…"
    var statusTitleSource = "Co²"
    lazy var messages: [String: [String: String]] = {
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("service/owner/locales.json"),
              let bytes = try? Data(contentsOf: url),
              let data = try? JSONSerialization.jsonObject(with: bytes) as? [String: [String: String]] else { return [:] }
        return data
    }()
    func localized(_ source: String) -> String {
        if let result = messages[language]?[source] { return result }
        for (pattern, key) in [("^本地管理就绪 · ([0-9]+) 条共享$", "本地管理就绪 · {count} 条共享"),
                               ("^Co² · 待确认 ([0-9]+)$", "Co² · 待确认 {count}"),
                               ("^Co² · 共享 ([0-9]+)$", "Co² · 共享 {count}")] {
            if let regex = try? NSRegularExpression(pattern: pattern),
               let match = regex.firstMatch(in: source, range: NSRange(source.startIndex..., in: source)),
               let range = Range(match.range(at: 1), in: source) {
                return (messages[language]?[key] ?? key).replacingOccurrences(of: "{count}", with: String(source[range]))
            }
        }
        return source
    }
    func setStatus(_ source: String) { statusSource = source; statusLabel?.stringValue = localized(source) }
    func setStatusTitle(_ source: String) { statusTitleSource = source; statusItem?.button?.title = localized(source) }
    func installLanguageScript(_ controller: WKUserContentController) {
        guard let bytes = try? JSONSerialization.data(withJSONObject: ["language": language, "info": updates.appInfo, "state": updates.state, "background": backgroundState]),
              let json = String(data: bytes, encoding: .utf8) else { return }
        controller.removeAllUserScripts()
        controller.addUserScript(WKUserScript(source: "{ const data = \(json); window.co2Language = data.language; window.co2AppInfo = data.info; window.co2UpdateState = data.state; window.co2BackgroundState = data.background; }", injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }
    func configureUpdates() {
        updates.localize = { [weak self] source in self?.localized(source) ?? source }
        updates.stateDidChange = { [weak self] in self?.publishUpdates() }
        updates.showAbout = { [weak self] in self?.showAboutPage() ?? false }
        updates.prepareInstallation = { [weak self] completion in
            guard let self = self else { completion(.failed); return }
            self.prepareUpdateInstallation(completion)
        }
        updates.start()
    }
    func publishUpdates() {
        guard let view = webView else { return }
        installLanguageScript(view.configuration.userContentController)
        guard let owner = managerOrigin, let current = view.url,
              current.scheme == owner.scheme, current.host == owner.host, current.port == owner.port,
              let bytes = try? JSONSerialization.data(withJSONObject: ["info": updates.appInfo, "state": updates.state]),
              let json = String(data: bytes, encoding: .utf8) else { return }
        view.evaluateJavaScript("{ const data = \(json); window.co2AppInfo = data.info; window.co2UpdateState = data.state; window.receiveCo2AppInfo?.(data.info); window.receiveCo2UpdateState?.(data.state); }", completionHandler: nil)
    }
    var backgroundSupported: Bool {
        !CommandLine.arguments.contains("--runtime-dir") && backgroundRegistration.available
    }
    var backgroundState: [String: Any] {
        let supported = backgroundSupported
        let registration = supported ? backgroundRegistration.status : "unavailable"
        // A foreground helper can still be waiting for managed launch on the next app startup.
        let foregroundOnly = !backgroundActive && (!supported || !backgroundRegistration.supportsManagedLaunch)
        let status: String
        if !backgroundEnabled { status = "disabled" }
        else if foregroundOnly && bridgeConnected { status = "foreground" }
        else if registration == "requires-approval" { status = "requires-approval" }
        else if !supported { status = "unavailable" }
        else if !usingManagedService {
            status = BackgroundRegistrationPolicy.foregroundStatus(registration: registration, connected: bridgeConnected,
                                                                    pendingEnable: backgroundEnablePendingRestart)
        }
        else if backgroundActive && bridgeConnected { status = "running" }
        else { status = helper?.isRunning == true ? "starting" : "stopped" }
        var state: [String: Any] = ["supported": supported, "enabled": backgroundEnabled,
                                    "status": status, "saving": backgroundSaveID != nil, "registration": registration,
                                    "foregroundOnly": foregroundOnly]
        if let message = backgroundMessage { state["message"] = message }
        if supported, let error = backgroundRegistrationError { state["registrationError"] = error }
        return state
    }
    func publishBackground() {
        guard let view = webView else { return }
        installLanguageScript(view.configuration.userContentController)
        guard let owner = managerOrigin, let current = view.url,
              current.scheme == owner.scheme, current.host == owner.host, current.port == owner.port,
              let bytes = try? JSONSerialization.data(withJSONObject: backgroundState),
              let json = String(data: bytes, encoding: .utf8) else { return }
        view.evaluateJavaScript("{ const state = \(json); window.co2BackgroundState = state; window.receiveCo2BackgroundState?.(state); }", completionHandler: nil)
    }
    func changeBackground(_ enabled: Bool) {
        guard backgroundSaveID == nil, helper?.isRunning == true, bridgeConnected else {
            backgroundMessage = "助手未连接，无法修改后台设置。"; publishBackground(); return
        }
        backgroundMessage = nil
        send("set-background", fields: ["enabled": enabled]); backgroundSaveID = sequence
        let requestID = sequence; publishBackground()
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self = self, self.backgroundSaveID == requestID else { return }
            self.backgroundSaveID = nil
            self.backgroundMessage = "后台设置保存结果未确认，请重新打开设置核对。"
            if let directory = self.activeRuntime, let enabled = try? BackgroundConfiguration.enabled(runtime: directory) {
                self.backgroundEnabled = enabled
            }
            self.publishBackground()
        }
    }
    func unregisterBackground(_ completion: @escaping (Bool) -> Void) {
        // An explicit temporary runtime must never change the installed app's
        // login service. This also keeps isolated native acceptance harmless.
        guard backgroundSupported else { completion(true); return }
        backgroundRegistration.unregister(completion)
    }
    var defaultRuntimeDir: String {
        BackgroundConfiguration.defaultRuntime().path
    }
    var runtimeDir: String {
        activeRuntime?.path ?? defaultRuntimeDir
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        if let bundleID = Bundle.main.bundleIdentifier,
           let existing = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first(where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }) {
            DistributedNotificationCenter.default().postNotificationName(Notification.Name("local.codexco2.manager.show"), object: nil)
            existing.activate(options: [.activateAllWindows]); NSApp.terminate(nil); return
        }
        NSApp.setActivationPolicy(.regular)
        buildMenus(); buildWindow(); configureUpdates(); showWindow(); launchHelper()
        let center = UNUserNotificationCenter.current(); center.delegate = self
        // Clear notifications from a previous process: their room IDs cannot
        // authorize or recover a new sharing service.
        center.removeAllDeliveredNotifications(); center.removeAllPendingNotificationRequests()
        center.getNotificationSettings { settings in DispatchQueue.main.async {
            self.notificationsAllowed = settings.authorizationStatus == .authorized
            self.syncAttentionNotifications()
        } }
        DistributedNotificationCenter.default().addObserver(self, selector: #selector(showFromNotification(_:)), name: Notification.Name("local.codexco2.manager.show"), object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(checkAfterWake(_:)), name: NSWorkspace.didWakeNotification, object: nil)
        if let link = pendingImportLink { pendingImportLink = nil; receiveImport(link) }
    }
    func application(_ application: NSApplication, open urls: [URL]) {
        guard urls.count == 1, let link = urls.first?.absoluteString,
              (link.hasPrefix("codex-co2://import?") || link.hasPrefix("codex-co2://import/?")), link.utf8.count <= 4096 else { return }
        if window == nil { pendingImportLink = link } else { receiveImport(link) }
    }
    private struct ImportReply: Decodable {
        struct Target: Decodable { let id: String, name: String }
        let phase: String
        let origin, error, id, name, title, sessionId, importId, workspace, attachmentSummary: String?
        let targets: [Target]?
        let changed, opened, canOpenHarness: Bool?
    }

    // The same short-lived worker keeps the selected plugin connection and
    // receipt in memory. Only the URL's origin is returned before confirmation.
    private final class ImportPipe {
        private let worker = Process(), input = Pipe(), output = Pipe()
        private let queue = DispatchQueue(label: "local.codexco2.import", qos: .userInitiated)

        init(resources: URL, runtime: String, language: String) {
            worker.executableURL = resources.appendingPathComponent("runtime/node")
            worker.arguments = [resources.appendingPathComponent("service/bin/receiver-import.mjs").path, "picker", runtime]
            worker.currentDirectoryURL = resources
            var environment = BackgroundConfiguration.environment(resources: resources)
            environment["CO2_RECEIVER_DESKTOP_APP"] = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.openai.codex")?.path
            environment["CO2_RECEIVER_CLAUDE_APP"] = NSWorkspace.shared.urlForApplication(
                withBundleIdentifier: "com.anthropic.claudefordesktop") == nil ? "0" : "1"
            environment["CO2_RECEIVER_LANGUAGE"] = language
            worker.environment = environment
            worker.standardInput = input
            worker.standardOutput = output
            worker.standardError = FileHandle.nullDevice
        }

        func request(_ command: [String: String], completion: @escaping (ImportReply?) -> Void) {
            queue.async {
                let reply: ImportReply?
                do {
                    if command["link"] != nil { try self.worker.run() }
                    guard self.worker.isRunning else { throw CocoaError(.fileReadUnknown) }
                    var line = try JSONSerialization.data(withJSONObject: command)
                    line.append(10)
                    try self.input.fileHandleForWriting.write(contentsOf: line)
                    var data = Data()
                    repeat {
                        let block = self.output.fileHandleForReading.availableData
                        if block.isEmpty || data.count + block.count > 32768 { throw CocoaError(.fileReadCorruptFile) }
                        data.append(block)
                    } while data.last != 10
                    reply = try JSONDecoder().decode(ImportReply.self, from: data)
                } catch { reply = nil }
                DispatchQueue.main.async { completion(reply) }
            }
        }

        func close() {
            queue.async {
                try? self.input.fileHandleForWriting.close()
                if self.worker.isRunning { self.worker.waitUntilExit() }
            }
        }
    }

    private func receiveImport(_ link: String) {
        showWindow()
        guard !importingLink else { setStatus("请先完成当前导入。"); return }
        guard let resources = Bundle.main.resourceURL else { message("无法启动导入助手，请重新打开 Co² 后重试。"); return }
        previousImportStatus = statusSource
        importingLink = true
        let pipe = ImportPipe(resources: resources, runtime: runtimeDir, language: language)
        askImport(pipe, ["link": link])
    }

    private func finishImport(_ pipe: ImportPipe, error: String? = nil) {
        pipe.close()
        importingLink = false
        if let error { message(error) } else if ["正在查找本机 Agent…", "正在连接 DeepSeek Harness…", "选择导入目标", "正在打开会话…"].contains(statusSource) { setStatus(previousImportStatus) }
    }

    private func askImport(_ pipe: ImportPipe, _ command: [String: String]) {
        let submitting = command["action"] == "import"
        let waiting = command["action"] == "waitForHarness"
        setStatus(waiting ? "正在连接 DeepSeek Harness…" : submitting ? "正在导入会话…" : "正在查找本机 Agent…")
        pipe.request(command) { reply in
            if let reply, reply.phase == "choose", let origin = reply.origin, let targets = reply.targets {
                self.chooseImport(pipe, origin: origin, targets: targets, changed: reply.changed == true,
                                  canOpenHarness: reply.canOpenHarness == true, requestedHarness: waiting)
            } else if let reply, reply.phase == "saved" {
                self.openImport(pipe, receipt: reply)
            } else {
                let error: String
                switch reply?.error {
                case "claim": error = "无法取得会话内容。请返回访客网页，重新点击导入。"
                case "invalid": error = "无法读取会话导入链接。"
                case "notSubmitted": error = "未能保存会话。请检查目标 Agent 和可用空间，返回访客网页重新导入。"
                default: error = submitting ? "无法确认是否已保存。请先在所选 Agent 中检查，以免重复导入。" : "无法启动导入助手，请重新打开 Co² 后重试。"
                }
                self.finishImport(pipe, error: error)
            }
        }
    }

    @objc private func selectImportTarget(_ sender: NSButton) {
        // AppKit groups adjacent radio buttons by target and action.
    }

    private func openHarnessForImport(_ completion: @escaping (Bool) -> Void) {
        guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.deepseek.dsh") else {
            completion(false); return
        }
        // Do not forward the invitation, project, or a proposed session.
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        NSWorkspace.shared.openApplication(at: app, configuration: configuration) { running, error in
            DispatchQueue.main.async { completion(running != nil && error == nil) }
        }
    }

    private func chooseImport(_ pipe: ImportPipe, origin: String, targets: [ImportReply.Target], changed: Bool,
                              canOpenHarness: Bool, requestedHarness: Bool) {
        setStatus("选择导入目标")
        let alert = NSAlert()
        alert.messageText = localized("导入到其他Agent")
        let scope = targets.isEmpty
            ? "暂时没有可用的 Agent。请打开 Codex Desktop、配置好 Code 模式的 Claude Desktop，或启用 Co² 插件的 DeepSeek Harness，然后刷新。"
            : "选择本机 Agent。确认后，Co² 会新建独立会话，保留提问、回复和可下载的附件。导入不会发送消息。"
        var text = localized("来自 {origin}").replacingOccurrences(of: "{origin}", with: origin)
        if changed { text += "\n\n" + localized("刚才选择的 Agent 已不可用，尚未领取会话。") }
        text += "\n\n" + localized(scope)
        if canOpenHarness {
            text += "\n\n" + localized(requestedHarness
                ? "DeepSeek Harness 尚未连接。请检查 Co² 插件是否已启用，按提示重启 Harness 后刷新列表。"
                : "打开 DeepSeek Harness 并连接 Co² 插件后，即可选择它。")
        }
        alert.informativeText = text
        let buttons = targets.map { NSButton(radioButtonWithTitle: $0.name, target: self, action: #selector(selectImportTarget(_:))) }
        let menu = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 330, height: 28))
        if !buttons.isEmpty {
            let preferred = requestedHarness ? targets.firstIndex { $0.id == "deepseek-harness" } ?? 0 : 0
            if buttons.count <= 6 {
                let list = NSStackView(views: buttons)
                list.orientation = .vertical
                list.alignment = .leading
                list.spacing = 10
                list.frame = NSRect(x: 0, y: 0, width: 330, height: CGFloat(30 * buttons.count))
                buttons[preferred].state = .on
                alert.accessoryView = list
            } else {
                menu.addItems(withTitles: targets.map(\.name))
                menu.selectItem(at: preferred)
                alert.accessoryView = menu
            }
            alert.addButton(withTitle: localized("导入"))
        }
        let openHarness = canOpenHarness ? alert.addButton(withTitle: localized("打开 DeepSeek Harness")) : nil
        let refresh = alert.addButton(withTitle: localized("刷新列表"))
        alert.addButton(withTitle: localized("取消")).keyEquivalent = "\u{1b}"
        let choice = alert.runModal()
        let action = choice.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        guard alert.buttons.indices.contains(action) else { finishImport(pipe); return }
        if choice == .alertFirstButtonReturn && !targets.isEmpty {
            let index = buttons.count > 6 ? menu.indexOfSelectedItem : buttons.firstIndex { $0.state == .on } ?? -1
            guard targets.indices.contains(index) else { finishImport(pipe); return }
            askImport(pipe, ["action": "import", "target": targets[index].id])
        } else if alert.buttons[action] === openHarness {
            setStatus("正在连接 DeepSeek Harness…")
            openHarnessForImport { opened in
                if !opened { self.message("无法打开 DeepSeek Harness，请手动打开后刷新列表。") }
                self.askImport(pipe, ["action": opened ? "waitForHarness" : "refresh"])
            }
        } else if alert.buttons[action] === refresh {
            askImport(pipe, ["action": "refresh"])
        } else { finishImport(pipe) }
    }

    private func openImport(_ pipe: ImportPipe, receipt: ImportReply) {
        guard let id = receipt.id, let name = receipt.name, let sessionId = receipt.sessionId,
              let importId = receipt.importId, UUID(uuidString: importId) != nil else {
            finishImport(pipe, error: "无法确认是否已保存。请先在所选 Agent 中检查，以免重复导入。")
            return
        }
        setStatus("正在打开会话…")
        pipe.request(["action": "reveal"]) { reply in
            func complete(_ opened: Bool) {
                let summary = receipt.attachmentSummary ?? ""
                if opened {
                    self.finishImport(pipe)
                    let status = self.localized("会话已导入到 {name}。").replacingOccurrences(of: "{name}", with: name)
                    self.setStatus(summary.isEmpty ? status : status + " " + summary)
                    if !summary.isEmpty && self.notificationsAllowed {
                        let content = UNMutableNotificationContent()
                        content.title = status
                        content.body = summary
                        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: importId, content: content, trigger: nil))
                    }
                    return
                }
                self.showWindow()
                let alert = NSAlert()
                alert.messageText = self.localized("已保存到 {name}，未能确认打开。").replacingOccurrences(of: "{name}", with: name)
                var location = self.localized("在 {name} 中查找「{title}」，或重试打开同一会话。")
                    .replacingOccurrences(of: "{name}", with: name).replacingOccurrences(of: "{title}", with: receipt.title ?? sessionId)
                if id == "deepseek-harness" {
                    location += "\n" + self.localized("请在 DeepSeek Harness 的工作区 {workspace} 中查找。")
                        .replacingOccurrences(of: "{workspace}", with: "Co² · " + importId.prefix(8))
                } else if id == "claude-code" {
                    alert.messageText = self.localized("已保存本地副本，Claude Desktop 尚未确认接收。")
                    location = self.localized("请在 Claude Desktop 的 Code 模式中输入 /resume，查找「{title}」，或重试打开同一会话。无需重复导入。")
                        .replacingOccurrences(of: "{title}", with: receipt.title ?? sessionId)
                }
                location += "\n\n" + self.localized("会话 ID") + "\n" + sessionId
                if let path = receipt.workspace { location += "\n" + self.localized("项目目录") + "\n" + path }
                alert.informativeText = summary.isEmpty ? location : location + "\n\n" + summary
                if reply != nil { alert.addButton(withTitle: self.localized("重新打开")) }
                alert.addButton(withTitle: self.localized("取消")).keyEquivalent = "\u{1b}"
                if alert.runModal() == .alertFirstButtonReturn && reply != nil {
                    self.openImport(pipe, receipt: receipt)
                } else {
                    self.finishImport(pipe)
                    self.setStatus(alert.messageText)
                }
            }

            guard reply?.opened == true, reply?.sessionId == sessionId, reply?.importId == importId,
                  reply?.id == id else { complete(false); return }
            let bundle: String, target: URL
            switch id {
            case "codex":
                guard let uuid = UUID(uuidString: sessionId) else { complete(false); return }
                bundle = "com.openai.codex"
                target = URL(string: "codex://threads/" + uuid.uuidString.lowercased())!
            case "deepseek-harness":
                // Harness already acknowledged selecting the new session.
                // This public link brings its window to the front only.
                bundle = "com.deepseek.dsh"
                target = URL(string: "dsh://open")!
            default: complete(true); return
            }
            guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { complete(false); return }
            NSWorkspace.shared.open([target], withApplicationAt: app, configuration: .init()) { _, error in
                DispatchQueue.main.async { complete(error == nil) }
            }
        }
    }
    @objc func checkAfterWake(_ notification: Notification) { send("check-network") }
    func applicationDidBecomeActive(_ notification: Notification) {
        publishBackground()
        UNUserNotificationCenter.current().getNotificationSettings { settings in DispatchQueue.main.async {
            self.notificationsAllowed = settings.authorizationStatus == .authorized
            self.syncAttentionNotifications()
        } }
    }
    func buildMenus() {
        let main = NSMenu(); let appItem = NSMenuItem(); let appMenu = NSMenu()
        appMenu.addItem(withTitle: localized("关于 Codex Co²"), action: #selector(about), keyEquivalent: "")
        appMenu.addItem(withTitle: localized("检查更新…"), action: #selector(checkUpdates), keyEquivalent: "")
        appMenu.addItem(withTitle: localized("设置…"), action: #selector(showSettings), keyEquivalent: ",")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: localized("退出 Codex Co²"), action: #selector(quit), keyEquivalent: "q")
        appItem.submenu = appMenu; main.addItem(appItem)
        let editItem = NSMenuItem(); let edit = NSMenu(title: localized("编辑"))
        for (title, action, key) in [("拷贝", "copy:", "c"), ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")] {
            edit.addItem(withTitle: localized(title), action: Selector(action), keyEquivalent: key)
        }
        editItem.submenu = edit; main.addItem(editItem); NSApp.mainMenu = main
        let windowItem = NSMenuItem(); let windowMenu = NSMenu(title: localized("窗口"))
        windowMenu.addItem(withTitle: localized("关闭窗口"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu; main.addItem(windowItem)
        if statusItem == nil { statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength) }
        setStatusTitle(statusTitleSource)
        let menu = NSMenu()
        for (title, action) in [("显示管理窗口", #selector(reopenManager)), ("打开 Codex", #selector(openDesktop)),
                                ("连接当前 Codex", #selector(connectCurrent)), ("停止全部共享", #selector(revokeAll)),
                                ("选择运行目录…", #selector(selectRuntime)), ("重新连接助手", #selector(retry))] {
            let item = menu.addItem(withTitle: localized(title), action: action, keyEquivalent: ""); item.target = self
        }
        menu.addItem(.separator())
        let quitItem = menu.addItem(withTitle: localized("退出"), action: #selector(quit), keyEquivalent: "q"); quitItem.target = self
        statusItem.menu = menu
    }
    func buildWindow() {
        let canvas = NSColor(calibratedWhite: 0.941, alpha: 1)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Codex Co²"; window.center(); window.delegate = self; window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .aqua); window.backgroundColor = canvas
        window.titlebarAppearsTransparent = true; window.minSize = NSSize(width: 900, height: 640)
        let root = NSView()
        statusLabel = NSTextField(labelWithString: localized(statusSource))
        statusLabel.font = .systemFont(ofSize: 10); statusLabel.textColor = .tertiaryLabelColor
        statusLabel.lineBreakMode = .byTruncatingTail
        let config = WKWebViewConfiguration(); config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self, name: "copyInvite")
        config.userContentController.add(self, name: "apiProject")
        config.userContentController.add(self, name: "languagePreference")
        config.userContentController.add(self, name: "notificationSettings")
        config.userContentController.add(self, name: "appUpdates")
        config.userContentController.add(self, name: "backgroundService")
        config.userContentController.add(self, name: "diagnosticLogs")
        installLanguageScript(config.userContentController)
        webView = WKWebView(frame: .zero, configuration: config); webView.navigationDelegate = self; webView.uiDelegate = self
        for view in [statusLabel!, webView!] {
            view.translatesAutoresizingMaskIntoConstraints = false; root.addSubview(view)
        }
        let explanation = NSTextField(wrappingLabelWithString: "")
        explanation.alignment = .center; explanation.font = .systemFont(ofSize: 14)
        let retry = NSButton(title: localized("重新连接助手"), target: self, action: #selector(self.retry))
        let actions = NSStackView(views: [retry]); actions.spacing = 12
        if backgroundSupported {
            let settings = NSButton(title: localized("打开系统后台设置"), target: self, action: #selector(openBackgroundSettings))
            actions.addArrangedSubview(settings)
        }
        let panel = NSStackView(views: [explanation, actions]); panel.orientation = .vertical; panel.spacing = 20
        panel.translatesAutoresizingMaskIntoConstraints = false; panel.isHidden = true
        root.addSubview(panel); startupPanel = panel; startupExplanation = explanation; startupRetry = retry
        window.contentView = root
        NSLayoutConstraint.activate([
            panel.centerXAnchor.constraint(equalTo: root.centerXAnchor), panel.centerYAnchor.constraint(equalTo: root.centerYAnchor),
            panel.widthAnchor.constraint(equalToConstant: 480),

            webView.topAnchor.constraint(equalTo: root.topAnchor), webView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: root.trailingAnchor), webView.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -24),
            statusLabel.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 24), statusLabel.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -24),
            statusLabel.centerYAnchor.constraint(equalTo: webView.bottomAnchor, constant: 10)
        ])
    }
    @objc func showSettings() {
        showWindow()
        webView?.evaluateJavaScript("window.showCo2Settings?.()", completionHandler: nil)
    }
    @objc func showWindow() { window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
    @objc func reopenManager() {
        showWindow()
        guard let owner = managerOrigin, let current = webView?.url,
              current.scheme == owner.scheme, current.host == owner.host, current.port == owner.port else { return }
        webView?.evaluateJavaScript("window.co2ManagerOpened?.()", completionHandler: nil)
    }
    @objc func showFromNotification(_ notification: Notification) { reopenManager() }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { reopenManager(); return true }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func windowShouldClose(_ sender: NSWindow) -> Bool { sender.orderOut(nil); return false }
    @objc func about() {
        if showAboutPage() { return }
        pendingAbout = true; showWindow()
        let alert = NSAlert(); alert.messageText = "Codex Co²"
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        let versionLabel = localized("版本 {version}（{build}）").replacingOccurrences(of: "{version}", with: version).replacingOccurrences(of: "{build}", with: build)
        alert.informativeText = [versionLabel, "Real-time collaboration for Codex", localized("共享一条 Codex 会话，一起推进工作。"), "",
                                 localized("Apple Silicon 内部试用包 · 未公证"), localized("连接日常 Codex，默认直接接收协作消息，可按会话开启审批。")].joined(separator: "\n")
        alert.addButton(withTitle: localized("好")); alert.addButton(withTitle: localized("检查更新…"))
        alert.addButton(withTitle: "GitHub")
        let answer = alert.runModal()
        if answer == .alertSecondButtonReturn { updates.check() }
        else if answer == .alertThirdButtonReturn, let url = UpdatePolicy.link("repository") { NSWorkspace.shared.open(url) }
    }
    @discardableResult func showAboutPage() -> Bool {
        guard let owner = managerOrigin, let current = webView?.url,
              current.scheme == owner.scheme, current.host == owner.host, current.port == owner.port else { return false }
        showWindow(); pendingAbout = true
        webView.evaluateJavaScript("window.showCo2About?.()") { [weak self] result, _ in
            if result as? Bool == true { self?.pendingAbout = false }
        }
        return true
    }
    @objc func checkUpdates() { updates.check() }
    @objc func openBackgroundSettings() {
        guard backgroundSupported else { return }
        backgroundRegistration.openSettings()
    }
    func message(_ text: String) { setStatus(text); let alert = NSAlert(); alert.messageText = "Codex Co²"; alert.informativeText = localized(text); alert.runModal() }

    func beginStartup() {
        let token = UUID(); startupAttempt = token; startupFailure = nil
        startupPanel?.isHidden = true
        setStatus("正在启动本地管理…"); setStatusTitle("Co² · 启动中")
        DispatchQueue.main.asyncAfter(deadline: .now() + startupTimeout) { [weak self] in
            guard let self = self, self.startupAttempt == token, self.ownerURL == nil,
                  !self.exiting, !self.changingRuntime, !self.serviceStopRequested else { return }
            let reason = self.backgroundSupported
                ? "本地管理启动超时。请检查系统登录项权限或重新连接助手。"
                : "本地管理启动超时。请重新连接助手。"
            self.failStartup(reason)
            // Only close the management bridge. An independent managed service
            // may still own shares; a timeout is never permission to kill it.
            if self.helper?.isRunning == true { self.helper?.terminate() }
        }
    }
    func failStartup(_ reason: String, detail: String? = nil) {
        startupAttempt = nil; startupFailure = reason
        setStatus(reason); setStatusTitle("Co² · 启动失败")
        startupExplanation?.stringValue = [localized(reason), detail].compactMap { $0 }.joined(separator: "\n")
        startupRetry?.isEnabled = helper == nil && managedStartAttempt == nil
        startupPanel?.isHidden = false
    }
    func didStopForeground(_ process: Process) {
        guard foregroundDaemon === process else { return }
        foregroundDaemon = nil
        let generation = helperGeneration
        // Another legitimate service may have won the private runtime lease.
        // Give the authenticated bridge a bounded chance to connect to it.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self = self, self.helperGeneration == generation,
                  self.foregroundDaemon == nil, !self.bridgeConnected else { return }
            self.reportForegroundFailure(process)
        }
    }
    func reportForegroundFailure(_ process: Process) {
        guard ownerURL == nil, startupFailure == nil, !serviceStopRequested,
              !exiting, !changingRuntime, !updates.installationAuthorized else { return }
        let label = process.terminationReason == .uncaughtSignal ? localized("终止信号") : localized("退出代码")
        failStartup("本地服务未能启动。请检查运行目录权限或重新连接助手。", detail: "\(label): \(process.terminationStatus)")
        if helper?.isRunning == true { helper?.terminate() }
    }
    func confirmBackgroundRegistrationIfReady() {
        guard usingManagedService, backgroundActive, bridgeConnected, ownerURL != nil,
              startupFailure == nil, let runtime = activeRuntime else { return }
        do { try backgroundRegistration.confirmReady(runtime: runtime) }
        catch {
            backgroundMessage = "后台启动状态未能保存，后续启动时将重新检查。"
            publishBackground()
        }
    }
    func finishManagedStart(_ result: BackgroundStartResult, attempt: UUID) {
        guard managedStartAttempt == attempt else { return }
        managedStartAttempt = nil
        startupRetry?.isEnabled = helper == nil
        if result == .cancelled {
            if startupFailure == nil && !exiting { failStartup("本地管理启动已取消，请重新连接助手。") }
            return
        }
        guard startupAttempt == attempt, startupFailure == nil, usingManagedService,
              backgroundEnabled, !exiting, !changingRuntime, !serviceStopRequested,
              !updates.installationAuthorized else { return }
        if result == .started { managedStartupRequired = true; launchBridge(); return }
        if result == .foreground, let resources = Bundle.main.resourceURL {
            usingManagedService = false
            managedStartupRequired = false
            backgroundMessage = "当前以前台方式运行。退出 Co² 后共享暂停；重新打开后可申请恢复。"
            launchForeground(resources: resources)
            return
        }
        let reason: String
        var detail: String?
        backgroundRegistrationError = nil
        switch result {
        case .missing: reason = "未找到后台服务。请重新连接助手。"
        case .timedOut: reason = "后台启动命令超时。请重新连接助手。"
        case .launchFailed: reason = "无法执行后台启动命令。请重新安装应用后重试。"
        case .unverified: reason = "无法确认后台服务状态。请稍后重新连接助手。"
        case .registrationFailed: reason = "后台服务登记未能更新。请检查系统登录项设置后重试。"
        case .requiresApproval: reason = "请在系统登录项中允许 Codex Co² 在后台运行，然后重试。"
        case .failed(let status):
            reason = "后台服务无法启动。请检查系统登录项设置后重试。"
            detail = "\(localized("退出代码")): \(status)"
            backgroundRegistrationError = ["domain": "launchctl", "code": status]
        case .started, .foreground, .cancelled: return
        }
        if result == .missing && backgroundRegistration.status != "enabled" { usingManagedService = false }
        backgroundMessage = reason
        publishBackground(); failStartup(reason, detail: detail)
    }
    func launchHelper() {
        guard helper == nil, startupAttempt == nil, managedStartAttempt == nil, !exiting, !changingRuntime,
              !updates.installationAuthorized, let resources = Bundle.main.resourceURL else { return }
        // A timed-out bridge does not prove its service has stopped. Reuse a
        // still-owned foreground daemon instead of starting a second one.
        if foregroundDaemon?.isRunning == true {
            bridgeLaunchAttempts = 0; serviceStopRequested = false; beginStartup(); launchBridge(); return
        }
        guard !CommandLine.arguments.contains("--isolated") else {
            let explanation = "此安装包仅支持连接日常 Codex。隔离实验请从源码运行。"
            setStatus(explanation); message(explanation); return
        }
        do {
            activeRuntime = try BackgroundConfiguration.runtime()
            backgroundEnabled = try BackgroundConfiguration.enabled(runtime: activeRuntime!)
            managedStartupRequired = backgroundEnabled && (managedStartupRequired || BackgroundConfiguration.hasRecoveryState(runtime: activeRuntime!))
        } catch {
            backgroundMessage = "后台设置无法读取，请检查运行目录权限。"
            publishBackground(); message(backgroundMessage!); return
        }
        backgroundMessage = nil; backgroundRegistrationError = nil; backgroundEnablePendingRestart = false
        bridgeLaunchAttempts = 0; serviceStopRequested = false; beginStartup()
        usingManagedService = backgroundEnabled && backgroundSupported
        if usingManagedService {
            // The registration layer checks the running job and the exact
            // bundled identity before it registers or launches any executable.
            managedStartupRequired = managedStartupRequired || backgroundRegistration.status == "enabled"
            let attempt = startupAttempt!; managedStartAttempt = attempt
            setStatus("正在核对后台服务登记…")
            backgroundRegistration.start(runtime: activeRuntime!, shouldContinue: { [weak self] in
                guard let self = self else { return false }
                return self.startupAttempt == attempt && self.startupFailure == nil && self.usingManagedService
                    && self.backgroundEnabled && !self.exiting && !self.changingRuntime
                    && !self.serviceStopRequested && !self.updates.installationAuthorized
            }, completion: { [weak self] result in self?.finishManagedStart(result, attempt: attempt) })
            return
        }
        else { launchForeground(resources: resources) }
    }
    func launchForeground(resources: URL) {
        guard foregroundDaemon?.isRunning != true, let activeRuntime = activeRuntime, startupFailure == nil,
              !exiting, !changingRuntime, !serviceStopRequested, !updates.installationAuthorized else { return }
        let daemon = Process(); daemon.executableURL = resources.appendingPathComponent("runtime/node")
        daemon.arguments = BackgroundConfiguration.arguments(resources: resources, runtime: activeRuntime, mode: "--daemon") + ["--foreground"]
        let official = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.openai.codex")
        if let official {
            daemon.arguments?.append(contentsOf: ["--desktop-app", official.path])
        }
        daemon.environment = BackgroundConfiguration.environment(resources: resources, desktop: official)
        daemon.currentDirectoryURL = resources
        daemon.standardInput = FileHandle.nullDevice; daemon.standardOutput = FileHandle.nullDevice; daemon.standardError = FileHandle.nullDevice
        daemon.terminationHandler = { [weak self] process in
            DispatchQueue.main.async { self?.didStopForeground(process) }
        }
        do { foregroundDaemon = daemon; try daemon.run() }
        catch {
            foregroundDaemon = nil; backgroundMessage = "无法启动内置助手。请重新安装完整的应用包。"
            publishBackground(); failStartup(backgroundMessage!); return
        }
        launchBridge()
    }
    func launchBridge() {
        guard helper == nil, startupFailure == nil, !exiting, !changingRuntime, !updates.installationAuthorized,
              let resources = Bundle.main.resourceURL, let activeRuntime = activeRuntime else { return }
        if startupAttempt == nil { beginStartup() }
        ownerURL = nil; activeRooms = nil; helperGeneration += 1; let generation = helperGeneration
        bridgeConnected = false; serviceStoppedConfirmed = false; bridgeLaunchAttempts += 1
        setStatus("正在启动本地管理…"); setStatusTitle("Co² · 启动中")
        let binaries = resources.appendingPathComponent("runtime")
        let process = Process(); process.executableURL = binaries.appendingPathComponent("node")
        process.arguments = BackgroundConfiguration.arguments(resources: resources, runtime: activeRuntime, mode: "--connect")
        process.currentDirectoryURL = resources
        process.environment = BackgroundConfiguration.environment(resources: resources)
        let stdinPipe = Pipe(), stdoutPipe = Pipe(); process.standardInput = stdinPipe; process.standardOutput = stdoutPipe
        process.standardError = FileHandle.nullDevice // Never log capabilities, authentication URLs or backend diagnostics.
        input = stdinPipe; output = stdoutPipe; outputBuffer = Data()
        stdoutPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            DispatchQueue.main.async {
                guard let self = self, self.helperGeneration == generation else { return }
                if data.isEmpty { handle.readabilityHandler = nil; return }
                self.consumeOutput(data)
            }
        }
        process.terminationHandler = { [weak self] _ in DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
            self?.didStopHelper(process, generation: generation)
        } }
        do {
            helper = process; try process.run()
            try? stdoutPipe.fileHandleForWriting.close()
            try? stdinPipe.fileHandleForReading.close()
        }
        catch {
            stdoutPipe.fileHandleForReading.readabilityHandler = nil
            helper = nil; input = nil; output = nil
            failStartup("无法启动内置助手。请重新安装完整的应用包。")
        }
    }
    func consumeOutput(_ data: Data) {
        outputBuffer.append(data)
        if outputBuffer.count > 131072 { stopHelper(); message("助手返回了无效数据，请重新连接。"); return }
        while let newline = outputBuffer.firstIndex(of: 10) {
            let line = outputBuffer[..<newline]; outputBuffer.removeSubrange(...newline)
            if let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any] { receive(object) }
        }
    }
    func send(_ command: String, fields: [String: Any] = [:]) {
        guard helper?.isRunning == true, let input = input else { message("助手未连接，请从菜单栏重新连接。"); return }
        sequence += 1
        var request = fields; request["type"] = command; request["id"] = sequence
        if let data = try? JSONSerialization.data(withJSONObject: request) {
            do { try input.fileHandleForWriting.write(contentsOf: data + Data([10])) }
            catch { setStatus("助手已断开"); finishDiagnostics(ok: false) }
        }
    }
    func finishDiagnostics(ok: Bool, fileName: String? = nil, eventCount: Int? = nil, revealed: Bool = false) {
        guard let requestID = diagnosticRequestID else { return }
        diagnosticRequestID = nil; diagnosticCommandID = nil
        var result: [String: Any] = ["requestId": requestID, "ok": ok, "revealed": revealed]
        if let fileName = fileName { result["fileName"] = fileName }
        if let eventCount = eventCount { result["eventCount"] = eventCount }
        guard let view = webView, let origin = managerOrigin, let current = view.url,
              current.scheme == origin.scheme, current.host == origin.host, current.port == origin.port,
              let bytes = try? JSONSerialization.data(withJSONObject: result), let json = String(data: bytes, encoding: .utf8) else { return }
        view.evaluateJavaScript("window.co2DiagnosticsResult?.(\(json))", completionHandler: nil)
    }
    func collectDiagnostics(_ requestID: Int) {
        guard diagnosticRequestID == nil else { return }
        diagnosticRequestID = requestID
        guard helper?.isRunning == true, input != nil else { finishDiagnostics(ok: false); return }
        diagnosticCommandID = sequence + 1
        send("collect-diagnostics")
        let commandID = diagnosticCommandID
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
            guard let self = self, let commandID = commandID, self.diagnosticCommandID == commandID else { return }
            self.finishDiagnostics(ok: false)
        }
    }
    func receive(_ object: [String: Any]) {
        let type = object["type"] as? String ?? ""
        if ["result", "error"].contains(type), let commandID = diagnosticCommandID, object["id"] as? Int == commandID {
            guard type == "result", object["command"] as? String == "collect-diagnostics",
                  let name = object["fileName"] as? String, let file = DiagnosticLogPolicy.file(name, runtime: runtimeDir) else {
                finishDiagnostics(ok: false); return
            }
            let count = object["eventCount"] as? Int
            NSWorkspace.shared.activateFileViewerSelecting([file])
            finishDiagnostics(ok: true, fileName: name, eventCount: count.flatMap { (0...500).contains($0) ? $0 : nil }, revealed: true)
            return
        }
        // The service owns its tunnel. A management bridge disconnect is never
        // evidence that the tunnel is orphaned.
        if type == "background-state", let enabled = object["enabled"] as? Bool {
            bridgeConnected = true; bridgeLaunchAttempts = 0; backgroundEnabled = enabled
            backgroundActive = object["background"] as? Bool == true
            if backgroundActive || foregroundDaemon?.isRunning != true {
                usingManagedService = backgroundActive
                managedStartupRequired = backgroundActive
            }
            if backgroundActive { backgroundMessage = nil }
            confirmBackgroundRegistrationIfReady()
            publishBackground()
        }
        if type == "stopped" { serviceStoppedConfirmed = true; backgroundActive = false; publishBackground() }
        if type == "result", object["command"] as? String == "set-background", let enabled = object["enabled"] as? Bool {
            backgroundSaveID = nil; backgroundEnabled = enabled; backgroundMessage = nil
            backgroundEnablePendingRestart = enabled && !usingManagedService && backgroundRegistration.supportsManagedLaunch
            if enabled && backgroundRegistrationError != nil && backgroundRegistration.status != "requires-approval" {
                backgroundMessage = "无法启用后台服务，请检查系统登录项设置。"
            }
            publishBackground()
        }
        if type == "error", backgroundSaveID != nil, object["id"] as? Int == backgroundSaveID {
            backgroundSaveID = nil; backgroundMessage = "后台设置未能保存，请重试。"; publishBackground()
        }
        if type == "ready", startupFailure == nil, let raw = object["ownerUrl"] as? String, let url = URL(string: raw), url.scheme == "http", url.host == "127.0.0.1", url.port != nil {
            startupAttempt = nil; startupFailure = nil; startupPanel?.isHidden = true
            ownerURL = url; managerOrigin = url; confirmBackgroundRegistrationIfReady()
            webView.load(URLRequest(url: url)); send("account"); return
        }
        if type == "status" {
            if let items = object["attention"] as? [[String: Any]] { updateAttention(items) }
            let phase = object["phase"] as? String ?? "starting", rooms = object["rooms"] as? Int ?? 0, pending = object["pending"] as? Int ?? 0
            activeRooms = rooms
            if startupFailure != nil { return }
            let network = (object["connection"] as? [String: Any])?["state"] as? String ?? ""
            setStatusTitle(pending > 0 ? "Co² · 待确认 \(pending)" : rooms > 0 ? "Co² · 共享 \(rooms)" : "Co²")
            if phase == "stopped" { updateAttention([]); setStatus("共享已停止") }
            else if phase == "waiting-desktop" { setStatus("等待日常 Codex 就绪后恢复共享服务。") }
            else if phase == "connecting" { setStatus("正在建立公网入口…") }
            else if network == "unavailable" { setStatus("公网入口无法访问，请检查连接") }
            else if network == "recovering" { setStatus("公网连接波动，正在恢复原链接") }
            else if network == "stopped" { setStatus("隧道已退出，请重建入口后重新分享") }
            else if (object["lanConnection"] as? [String: Any])?["state"] as? String == "unavailable" { setStatus("内网入口不可用") }
            else { setStatus("本地管理就绪 · \(rooms) 条共享") }
        }
        if type == "error" { message(object["message"] as? String ?? "操作失败，请重试。") }
        if type == "result", object["command"] as? String == "account", object["authenticated"] as? Bool == false {
            setStatus("尚未登录独立账号 · 点击“独立账号登录”")
        }
        if type == "result", object["command"] as? String == "connect-current" {
            setStatus("已连接当前 Codex · 在管理页选择会话")
        }
        if type == "result", object["command"] as? String == "login", let raw = object["authUrl"] as? String,
           let url = URL(string: raw), url.scheme == "https", ["auth.openai.com", "auth0.openai.com", "chatgpt.com"].contains(url.host ?? "") {
            NSWorkspace.shared.open(url); setStatus("请在浏览器完成独立登录")
        }
        if type == "login-completed" { setStatus(object["success"] as? Bool == true ? "独立账号已登录，请刷新会话列表" : "登录未完成，请重试") }
    }
    func updateAttention(_ items: [[String: Any]]) {
        var current: [String: [String: Any]] = [:]
        for item in items {
            guard let id = item["id"] as? String, id.count < 200,
                  let kind = item["kind"] as? String, attentionTitles[kind] != nil,
                  let members = item["members"] as? [String], !members.isEmpty else { continue }
            current[id] = item
        }
        let removed = Set(attention.keys).subtracting(current.keys)
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: Array(removed))
        center.removePendingNotificationRequests(withIdentifiers: Array(removed))
        attention = current
        if !attention.isEmpty && !requestedNotifications && !notificationsAllowed { requestNotifications() }
        syncAttentionNotifications()
        openPendingAttention()
    }
    func requestNotifications() {
        guard !requestingNotifications else { return }
        requestedNotifications = true; requestingNotifications = true
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            DispatchQueue.main.async {
                self.requestingNotifications = false; self.notificationsAllowed = granted
                if granted { self.syncAttentionNotifications() }
            }
        }
    }
    func syncAttentionNotifications() {
        NSApp.dockTile.badgeLabel = attention.isEmpty ? nil : String(attention.values.reduce(0) { $0 + ($1["count"] as? Int ?? 1) })
        let changed = notificationLedger.reconcile(attention.mapValues { Set($0["members"] as? [String] ?? []) }, enabled: notificationsAllowed)
        for id in changed {
            guard let item = attention[id], let kind = item["kind"] as? String else { continue }
            let content = UNMutableNotificationContent()
            content.title = localized(attentionTitles[kind] ?? "协作通知")
            content.body = localized(kind == "tool" ? "点击查看对应共享，工具审批仍需在原生会话中处理。" : "点击打开 Codex Co²，查看并处理对应事项。")
            content.sound = .default; content.threadIdentifier = item["roomId"] as? String ?? "manager"
            content.userInfo = ["attentionID": id]
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) { _ in
                DispatchQueue.main.async {
                    if self.attention[id] == nil { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [id]) }
                }
            }
        }
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let id = response.notification.request.content.userInfo["attentionID"] as? String
        DispatchQueue.main.async {
            if response.actionIdentifier == UNNotificationDefaultActionIdentifier, let id = id {
                self.pendingAttentionID = id; self.showWindow(); self.openPendingAttention()
            }
            completionHandler()
        }
    }
    func openPendingAttention() {
        guard let id = pendingAttentionID, let owner = ownerURL, let current = webView?.url,
              current.scheme == owner.scheme, current.host == owner.host, current.port == owner.port,
              let bytes = try? JSONSerialization.data(withJSONObject: [id]), let json = String(data: bytes, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.openCo2Attention?.(\(json)[0])") { result, _ in
            if result as? Bool == true && self.pendingAttentionID == id { self.pendingAttentionID = nil }
        }
    }
    @objc func openDesktop() { send("open-desktop") }
    @objc func connectCurrent() {
        if helper == nil { launchHelper() } else { send("connect-current") }
    }
    @objc func login() { send("login") }
    @objc func revokeAll() { send("revoke-all") }
    func stopHelper() { serviceStopRequested = true; send("shutdown") }
    @objc func retry() {
        if helper != nil { message("助手仍在运行。请先退出应用，再重新打开。"); return }
        launchHelper()
    }
    @objc func selectRuntime() {
        let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.showsHiddenFiles = true
        panel.message = localized("选择已有的独立 .coop 目录。此操作不搬迁或合并数据；请先停止使用它的其他助手。")
        guard panel.runModal() == .OK, let url = panel.url else { return }
        guard url.lastPathComponent == ".coop" else { message("请选择名为 .coop 的独立运行目录。"); return }
        changingRuntime = true
        // Changing the runtime is an explicit ownership boundary. Revoke old
        // sharing before a second runtime can become active.
        if helper?.isRunning == true { send("revoke-all") }
        beginHelperShutdown(forceOnTimeout: false) { [weak self] success in
            guard let self = self else { return }
            guard success else { self.changingRuntime = false; self.message("无法停止本地助手，运行目录未更改。"); return }
            self.unregisterBackground { stopped in
                self.changingRuntime = false
                guard stopped else { self.message("无法停止后台启动，运行目录未更改。"); return }
                do {
                    try BackgroundConfiguration.saveRuntime(url)
                    self.message("运行目录已保存。退出并重新打开应用后生效。")
                } catch { self.message("无法保存运行目录，请检查目录权限。") }
            }
        }
    }
    @objc func quit() { NSApp.terminate(nil) }
    func didStopHelper(_ process: Process, generation: Int) {
        guard helperGeneration == generation, helper === process else { return }
        output?.fileHandleForReading.readabilityHandler = nil
        if let handle = output?.fileHandleForReading, let remaining = try? handle.readToEnd(), !remaining.isEmpty { consumeOutput(remaining) }
        finishDiagnostics(ok: false)
        helper = nil; ownerURL = nil
        input = nil; output = nil
        startupRetry?.isEnabled = managedStartAttempt == nil
        updateAttention([]); activeRooms = 0
        let wasConnected = bridgeConnected; bridgeConnected = false; backgroundActive = false
        let wasStopping = helperStopToken != nil
        if wasStopping {
            // Pipe readability callbacks already queued on the main thread may
            // contain the final acknowledgement. Check after those callbacks.
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                if self.serviceStoppedConfirmed { self.waitForForegroundExit() }
                else { self.finishHelperShutdown(false) }
            }
        }
        let intentionalStop = wasStopping || serviceStopRequested || serviceStoppedConfirmed || startupFailure != nil || exiting
            || changingRuntime || updates.installationAuthorized
        let managedAvailable = usingManagedService && backgroundEnabled && backgroundRegistration.status == "enabled"
        if let delay = BackgroundBridgePolicy.reconnectDelay(attempt: bridgeLaunchAttempts, wasConnected: wasConnected,
                                                             managedAvailable: managedAvailable, intentionalStop: intentionalStop) {
            publishBackground()
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self, self.helperGeneration == generation, !self.serviceStopRequested else { return }
                self.launchBridge()
            }
            return
        }
        publishBackground()
        if !exiting && startupFailure == nil {
            startupAttempt = nil
            if managerOrigin == nil && !intentionalStop { failStartup("本地服务未能启动。请检查运行目录权限或重新连接助手。") }
            else { setStatus("助手已停止，可从菜单栏重新连接"); setStatusTitle("Co² · 已停止") }
        }
    }
    func beginHelperShutdown(forceOnTimeout: Bool, completion: @escaping (Bool) -> Void) {
        serviceStopRequested = true; startupAttempt = nil
        guard managedStartAttempt == nil else { completion(false); return }
        guard let process = helper, process.isRunning, bridgeConnected else {
            // A missing bridge does not prove the independent service stopped.
            completion(serviceStoppedConfirmed || (!usingManagedService && foregroundDaemon?.isRunning != true)); return
        }
        let generation = helperGeneration
        helperStopWaiters.append(completion); helperStopForce = helperStopForce || forceOnTimeout
        guard helperStopToken == nil else { return }
        let token = UUID(); helperStopToken = token; serviceStoppedConfirmed = false
        send("shutdown")
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self = self, self.helperStopToken == token else { return }
            if !process.isRunning { self.didStopHelper(process, generation: generation); return }
            // Killing the bridge cannot prove its independent service stopped.
            // Leave the application/update open when graceful cleanup fails.
            self.finishHelperShutdown(false)
        }
    }
    func finishHelperShutdown(_ success: Bool) {
        helperStopToken = nil; helperStopForce = false
        let waiters = helperStopWaiters; helperStopWaiters.removeAll()
        for callback in waiters { callback(success) }
    }
    func waitForForegroundExit(attempt: Int = 0) {
        guard helperStopToken != nil else { return }
        if foregroundDaemon?.isRunning != true { foregroundDaemon = nil; finishHelperShutdown(true); return }
        if attempt >= 100 { finishHelperShutdown(false); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in self?.waitForForegroundExit(attempt: attempt + 1) }
    }
    func prepareUpdateInstallation(_ completion: @escaping (UpdatePreparationResult) -> Void) {
        if helper?.isRunning == true && activeRooms != 0 {
            let alert = NSAlert(); alert.messageText = localized("结束共享并更新")
            alert.informativeText = localized("更新会暂时停止共享。开启共享恢复记录时，已获准的访客可用原浏览器和有效内网链接返回。公网临时链接需要重新分享。")
            alert.addButton(withTitle: localized("结束共享并更新")); alert.addButton(withTitle: localized("取消"))
            guard alert.runModal() == .alertFirstButtonReturn else { completion(.cancelled); return }
        }
        beginHelperShutdown(forceOnTimeout: false) { [weak self] success in
            guard let self = self, success else { completion(.failed); return }
            // Stop login/retry ownership before Sparkle replaces Resources.
            self.unregisterBackground { stopped in completion(stopped ? .ready : .failed) }
        }
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if updates.preventsTermination {
            updates.cancel(); setStatus("更新正在取消，请稍后再次退出。"); return .terminateCancel
        }
        if backgroundSaveID != nil { setStatus("正在保存后台设置，请稍后再次退出。"); return .terminateCancel }
        if backgroundEnabled && managedStartupRequired && helper == nil && foregroundDaemon?.isRunning != true && !updates.installationAuthorized {
            // Startup never acquired a manager connection. Quit may cancel its
            // registration transaction, but does not claim the service stopped.
            exiting = true; serviceStopRequested = true; startupAttempt = nil
            return .terminateNow
        }
        if backgroundEnabled && usingManagedService && !updates.installationAuthorized {
            exiting = true
            // Closing this pipe only detaches management. An independent
            // service is not ours to kill merely because its handshake is late.
            try? input?.fileHandleForWriting.close()
            return .terminateNow
        }
        if helper?.isRunning != true && !usingManagedService && foregroundDaemon?.isRunning != true { return .terminateNow }
        if !backgroundEnabled && (helper?.isRunning != true || !bridgeConnected) {
            exiting = true
            unregisterBackground { [weak self] stopped in
                if !stopped { self?.exiting = false }
                NSApp.reply(toApplicationShouldTerminate: stopped)
            }
            return .terminateLater
        }
        exiting = true
        beginHelperShutdown(forceOnTimeout: true) { [weak self] success in
            guard let self = self else { NSApp.reply(toApplicationShouldTerminate: false); return }
            if !success { self.exiting = false; NSApp.reply(toApplicationShouldTerminate: false); return }
            if !self.backgroundEnabled {
                self.unregisterBackground { stopped in
                    if !stopped { self.exiting = false }
                    NSApp.reply(toApplicationShouldTerminate: stopped)
                }
            } else { NSApp.reply(toApplicationShouldTerminate: true) }
        }
        return .terminateLater
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload, action.sourceFrame.isMainFrame,
           let owner = ownerURL, let target = action.request.url,
           target.absoluteString.hasPrefix("blob:\(owner.scheme ?? "")://\(owner.host ?? ""):\(owner.port ?? 0)/") {
            decisionHandler(.download); return
        }
        guard let target = action.request.url, let owner = ownerURL,
              target.scheme == owner.scheme, target.host == owner.host, target.port == owner.port else { decisionHandler(.cancel); return }
        decisionHandler(.allow)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let name = (suggestedFilename as NSString).lastPathComponent
        guard ["md", "zip", "html"].contains((name as NSString).pathExtension.lowercased()) else {
            completionHandler(nil); return
        }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.begin { result in completionHandler(result == .OK ? panel.url : nil) }
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let owner = ownerURL, let current = webView.url,
              current.scheme == owner.scheme, current.host == owner.host, current.port == owner.port,
              let bytes = try? JSONSerialization.data(withJSONObject: [NSFullUserName()], options: []),
              let argument = String(data: bytes, encoding: .utf8) else { return }
        // The existing Desktop interface exposes no account display name.
        // Use the local macOS name without reading Codex credentials or profiles.
        webView.evaluateJavaScript("window.setCo2SuggestedName?.(\(argument)[0])", completionHandler: nil)
        publishUpdates()
        publishBackground()
        if pendingAbout { showAboutPage() }
        openPendingAttention()
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        // Language is a local preference and remains editable if the helper stops.
        // Invitation copying still requires the currently active owner endpoint.
        guard message.frameInfo.isMainFrame, message.webView === webView,
              let owner = ["languagePreference", "appUpdates"].contains(message.name) ? managerOrigin : ownerURL,
              message.frameInfo.securityOrigin.protocol == owner.scheme,
              message.frameInfo.securityOrigin.host == owner.host,
              message.frameInfo.securityOrigin.port == owner.port else { return }
        if message.name == "apiProject", message.body as? String == "choose" {
            let panel = NSOpenPanel()
            panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = true
            panel.message = localized("选择允许 API 分享的项目目录")
            guard panel.runModal() == .OK, owner == ownerURL,
                  let bytes = try? JSONSerialization.data(withJSONObject: panel.urls.map { $0.path }),
                  let json = String(data: bytes, encoding: .utf8) else { return }
            webView.evaluateJavaScript("window.co2ApiProjects?.(\(json))", completionHandler: nil)
            return
        }
        if message.name == "appUpdates" {
            guard let object = message.body as? [String: Any] else { return }
            updates.handle(object); return
        }
        if message.name == "backgroundService", let (action, enabled) = BackgroundConfiguration.action(message.body) {
            if action == "set", let enabled = enabled { changeBackground(enabled) }
            else if action == "settings" { openBackgroundSettings() }
            else { publishBackground() }
            return
        }
        if message.name == "diagnosticLogs", let requestID = DiagnosticLogPolicy.requestID(message.body) {
            collectDiagnostics(requestID); return
        }
        if message.name == "languagePreference" {
            guard let value = message.body as? String, ["zh-CN", "zh-TW", "en"].contains(value) else { return }
            language = value; UserDefaults.standard.set(value, forKey: "interfaceLanguage")
            installLanguageScript(webView.configuration.userContentController)
            buildMenus(); setStatus(statusSource); return
        }
        if message.name == "notificationSettings", message.body as? String == "enable" {
            UNUserNotificationCenter.current().getNotificationSettings { settings in DispatchQueue.main.async {
                if settings.authorizationStatus == .denied {
                    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.notifications") { NSWorkspace.shared.open(url) }
                } else { self.requestNotifications() }
            } }
            return
        }
        guard message.name == "copyInvite", let result = InvitationClipboard.response(to: message.body),
              let bytes = try? JSONSerialization.data(withJSONObject: result), let json = String(data: bytes, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.co2InviteCopyResult?.(\(json))", completionHandler: nil)
    }
}
@main
enum CodexCo2Application {
    static func main() {
        if BackgroundConfiguration.runAgentIfRequested() { return }
        let delegate = AppDelegate()
        let application = NSApplication.shared
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }
}
