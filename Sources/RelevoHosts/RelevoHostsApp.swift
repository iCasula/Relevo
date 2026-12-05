import AppKit
import ServiceManagement
import SwiftUI
import UserNotifications
import WebKit

/// Relevo Hosts: the cross-platform desktop app (Host/ui, served by `relevo-host desktop`) in a native Mac shell
/// that lives in the menu bar. The window can be closed: the page stays loaded, so the agents' questions,
/// permission requests and the orchestrator's messages still arrive, as system notifications.
@main
struct RelevoHostsApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @ObservedObject private var model = HostsModel.shared

    var body: some Scene {
        MenuBarExtra {
            MenuContent(model: model)
        } label: {
            MenuLabel(model: model)
        }
        .menuBarExtraStyle(.menu)
    }
}

// MARK: - Menu bar

struct MenuLabel: View {
    @ObservedObject var model: HostsModel
    var body: some View {
        let pending = model.waiting + model.attention
        HStack(spacing: 3) {
            Image(systemName: pending > 0 ? "person.3.sequence.fill" : "person.3.sequence")
            if pending > 0 { Text("\(pending)") }
        }
    }
}

struct MenuContent: View {
    @ObservedObject var model: HostsModel
    @State private var launchAtLogin = SMAppService.mainApp.status == .enabled

    var body: some View {
        Button("Open Relevo") { model.showWindow() }
            .keyboardShortcut("o")
        Divider()
        Text(model.summary)
        if model.waiting > 0 { Text("\(model.waiting) waiting for your answer") }
        if model.attention > 0 { Text(model.attention == 1 ? "\(model.attention) message from the team for you" : "\(model.attention) messages from the team for you") }
        if !model.hosts.isEmpty {
            Divider()
            ForEach(model.hosts) { host in
                Text("\(host.state == "connected" ? "●" : "○") \(host.name)")
            }
        }
        if let problem = model.problem {
            Divider()
            Text(problem)
        }
        Divider()
        Toggle("Open at login", isOn: $launchAtLogin)
            .onChange(of: launchAtLogin) { _, on in
                do { if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } } catch {
                    launchAtLogin = SMAppService.mainApp.status == .enabled
                }
            }
        Button("Quit Relevo Hosts") { NSApp.terminate(nil) }
            .keyboardShortcut("q")
    }
}

// MARK: - Model

struct HostRow: Identifiable, Hashable {
    let id: String
    let name: String
    let state: String
}

@MainActor
final class HostsModel: NSObject, ObservableObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate, UNUserNotificationCenterDelegate {
    static let shared = HostsModel()

    @Published var working = 0
    @Published var waiting = 0
    @Published var attention = 0
    @Published var hosts: [HostRow] = []
    @Published var problem: String?

    var summary: String {
        if hosts.isEmpty { return problem == nil ? String(localized: "No hosts connected") : String(localized: "Unavailable") }
        return working == 0 ? String(localized: "No agents working")
            : working == 1 ? String(localized: "\(working) agent working") : String(localized: "\(working) agents working")
    }

    private var window: NSWindow?
    private var webView: WKWebView?
    private var backend: Process?
    private let port = Int(ProcessInfo.processInfo.environment["RELEVO_DESKTOP_PORT"] ?? "") ?? 47822
    private let dataDir = (ProcessInfo.processInfo.environment["RELEVO_DESKTOP_DATA"] as NSString?)?.expandingTildeInPath
        ?? NSHomeDirectory() + "/.relevo-desktop"

    // MARK: Start

    func start() {
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        Task {
            if !(await isServing()) { launchBackend() }
            for _ in 0..<60 where !(await isServing()) { try? await Task.sleep(for: .milliseconds(250)) }
            guard await isServing() else {
                problem = String(localized: "The background process won't start (see ~/.relevo-desktop/logs/desktop.log)")
                showWindow()
                return
            }
            loadPage()
            // First run: show the window so it can be paired with a host.
            if !UserDefaults.standard.bool(forKey: "opened") { UserDefaults.standard.set(true, forKey: "opened"); showWindow() }
            await keepServing()
        }
    }

    /// The background part can go away under the window (an update that doesn't come back, a crash, someone
    /// killing Node): look every few seconds and, after two misses in a row, start it again and reload the page.
    /// One miss alone is the moment between the old process and the new one during an update.
    private func keepServing() async {
        var misses = 0
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(5))
            if await isServing() { misses = 0; continue }
            misses += 1
            guard misses >= 2 else { continue }
            misses = 0
            if backend?.isRunning != true { launchBackend() }
            for _ in 0..<40 where !(await isServing()) { try? await Task.sleep(for: .milliseconds(250)) }
            if await isServing() { problem = nil; loadPage() }
        }
    }

    private func isServing() async -> Bool {
        guard let url = URL(string: "http://127.0.0.1:\(port)/") else { return false }
        var request = URLRequest(url: url)
        request.timeoutInterval = 1.5
        return (try? await URLSession.shared.data(for: request)) != nil
    }

    /// `node relevo-host.mjs desktop --serve`, as installed by Host/deploy/install-mac-desktop.sh.
    private func launchBackend() {
        let support = NSHomeDirectory() + "/Library/Application Support/Relevo Desktop"
        var node = "/usr/local/bin/node", script = support + "/app/relevo-host.mjs"
        if let data = FileManager.default.contents(atPath: support + "/launcher.json"),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: String] {
            node = json["node"] ?? node
            script = json["script"] ?? script
        }
        guard FileManager.default.isExecutableFile(atPath: node), FileManager.default.fileExists(atPath: script) else {
            problem = String(localized: "Node or the program is missing: run Host/deploy/install-mac-desktop.sh again")
            return
        }
        try? FileManager.default.createDirectory(atPath: dataDir + "/logs", withIntermediateDirectories: true)
        let logPath = dataDir + "/logs/desktop.log"
        if !FileManager.default.fileExists(atPath: logPath) { FileManager.default.createFile(atPath: logPath, contents: nil) }
        let log = FileHandle(forWritingAtPath: logPath)
        log?.seekToEndOfFile()
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [script, "desktop", "--serve"]
        p.standardOutput = log
        p.standardError = log
        do { try p.run(); backend = p } catch { problem = String(localized: "Couldn't start Node: \(error.localizedDescription)") }
    }

    func stop() {
        backend?.terminate()
    }

    // MARK: Window

    private func makeWindow() {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "relevo")
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        let web = EditingWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                         styleMask: [.titled, .closable, .miniaturizable, .resizable],
                         backing: .buffered, defer: false)
        // A real title bar: the page never sits under the window buttons, and the window moves, resizes,
        // zooms (double-click or the green button) and goes full screen like any other.
        w.title = "Relevo Hosts"
        w.titleVisibility = .visible
        w.collectionBehavior.insert(.fullScreenPrimary)
        w.isReleasedWhenClosed = false
        w.minSize = NSSize(width: 820, height: 520)
        w.contentView = web
        w.center()
        w.setFrameAutosaveName("RelevoHostsWindow")
        w.delegate = self
        window = w
        webView = web
    }

    private func loadPage() {
        if webView == nil { makeWindow() }
        // The token in the link sets the page's cookie (the server only answers this machine).
        let token = (try? String(contentsOfFile: dataDir + "/desktop/ui-token", encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let url = URL(string: "http://127.0.0.1:\(port)/?t=\(token)") { webView?.load(URLRequest(url: url)) }
    }

    func showWindow() {
        if window == nil { makeWindow(); loadPage() }
        NSApp.setActivationPolicy(.regular)
        AppDelegate.installMenu()
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    /// Closing only hides it: the page keeps running for the notifications.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        NSApp.setActivationPolicy(.accessory)
        return false
    }

    // MARK: Page ↔ app

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        let hosts = (body["hosts"] as? [[String: Any]] ?? []).map {
            HostRow(id: $0["id"] as? String ?? UUID().uuidString, name: $0["name"] as? String ?? "Host", state: $0["state"] as? String ?? "")
        }
        let working = body["working"] as? Int ?? 0, waiting = body["waiting"] as? Int ?? 0, attention = body["attention"] as? Int ?? 0
        let title = body["title"] as? String ?? "Relevo", text = body["body"] as? String ?? ""
        let hostId = body["hostId"] as? String ?? "", threadId = body["threadId"] as? String ?? ""
        switch type {
        case "status":
            self.working = working
            self.waiting = waiting
            self.attention = attention
            self.hosts = hosts
            self.problem = nil
            NSApp.dockTile.badgeLabel = waiting + attention > 0 ? "\(waiting + attention)" : nil
        case "notify":
            notify(title: title, body: text, hostId: hostId, threadId: threadId)
        default:
            break
        }
    }

    private func notify(title: String, body: String, hostId: String, threadId: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.userInfo = ["hostId": hostId, "threadId": threadId]
        content.threadIdentifier = "\(hostId)/\(threadId)"
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let hostId = info["hostId"] as? String ?? "", threadId = info["threadId"] as? String ?? ""
        Task { @MainActor in
            self.showWindow()
            let js = "window.relevoOpen && window.relevoOpen(\(Self.jsString(hostId)), \(Self.jsString(threadId)))"
            _ = try? await self.webView?.evaluateJavaScript(js)
        }
        completionHandler()
    }

    private static func jsString(_ s: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [s])
        return String(data: data ?? Data(), encoding: .utf8).map { String($0.dropFirst().dropLast()) } ?? "\"\""
    }

    // Links (PRs, docs, sign-in pages) open in the browser, not inside the app.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let local = url?.host == "127.0.0.1" || url?.host == "localhost" || url?.scheme == "about" || url?.scheme == "data" || url?.scheme == "blob"
        if !local, let url, navigationAction.navigationType == .linkActivated {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    /// The page reloads itself after an update; if the background part restarted, load it again.
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Task { try? await Task.sleep(for: .seconds(2)); self.loadPage() }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        Task { try? await Task.sleep(for: .seconds(2)); self.loadPage() }
    }

    // JavaScript alerts (the page uses its own sheets, but just in case).
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        completionHandler()
    }
}

// MARK: - Web view

/// ⌘C, ⌘V, ⌘X, ⌘A, ⌘Z and ⇧⌘Z straight to the page. A menu-bar app (SwiftUI's MenuBarExtra) doesn't keep a
/// main menu of its own, and without its Edit items these keys never reached the web view.
final class EditingWebView: WKWebView {
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting([.capsLock, .numericPad, .function])
        guard mods == .command || mods == [.command, .shift], let key = event.charactersIgnoringModifiers?.lowercased() else {
            return super.performKeyEquivalent(with: event)
        }
        let action: Selector? = switch (key, mods == .shift.union(.command)) {
        case ("c", false): #selector(NSText.copy(_:))
        case ("v", false): #selector(NSText.paste(_:))
        case ("x", false): #selector(NSText.cut(_:))
        case ("a", false): #selector(NSText.selectAll(_:))
        case ("z", false): Selector(("undo:"))
        case ("z", true): Selector(("redo:"))
        default: nil
        }
        if let action, window?.firstResponder is NSView, NSApp.sendAction(action, to: nil, from: self) { return true }
        return super.performKeyEquivalent(with: event)
    }
}

// MARK: - App delegate

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        Self.installMenu()
        MainActor.assumeIsolated { HostsModel.shared.start() }
    }

    func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated { HostsModel.shared.stop() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        MainActor.assumeIsolated { HostsModel.shared.showWindow() }
        return true
    }

    /// The Edit menu, for the menu bar. SwiftUI may swap it for its own when the window opens, so it is put
    /// back each time; the keys themselves don't depend on it (EditingWebView).
    static func installMenu() { NSApp.mainMenu = mainMenu() }

    private static func mainMenu() -> NSMenu {
        let menu = NSMenu()
        let app = NSMenuItem()
        app.submenu = NSMenu(title: "Relevo Hosts")
        app.submenu?.addItem(withTitle: String(localized: "Hide Relevo Hosts"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.submenu?.addItem(.separator())
        app.submenu?.addItem(withTitle: String(localized: "Quit Relevo Hosts"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(app)
        let edit = NSMenuItem()
        edit.submenu = NSMenu(title: String(localized: "Edit"))
        edit.submenu?.addItem(withTitle: String(localized: "Undo"), action: Selector(("undo:")), keyEquivalent: "z")
        edit.submenu?.addItem(withTitle: String(localized: "Redo"), action: Selector(("redo:")), keyEquivalent: "Z")
        edit.submenu?.addItem(.separator())
        edit.submenu?.addItem(withTitle: String(localized: "Cut"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.submenu?.addItem(withTitle: String(localized: "Copy"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.submenu?.addItem(withTitle: String(localized: "Paste"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.submenu?.addItem(withTitle: String(localized: "Select All"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        menu.addItem(edit)
        let window = NSMenuItem()
        window.submenu = NSMenu(title: String(localized: "Window"))
        window.submenu?.addItem(withTitle: String(localized: "Close"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        window.submenu?.addItem(withTitle: String(localized: "Minimize"), action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        menu.addItem(window)
        return menu
    }
}
