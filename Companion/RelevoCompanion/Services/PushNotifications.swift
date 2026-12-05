import UIKit
import UserNotifications
import RelevoProtocol

/// Ordinary push notifications: the host sends them through APNs when an agent needs you (a question, a
/// permission, a command the guard held) and the app isn't open. Tapping one opens that thread.
@MainActor
final class PushNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = PushNotifications()

    /// This device's APNs token, as hex (sent to each host with the Live Activity registration).
    private(set) var token: String? = UserDefaults.standard.string(forKey: "apnsAlertToken")
    /// Called when the token arrives or changes, to tell the connected host.
    var onToken: (() -> Void)?
    /// A notification was tapped: the host (serverId) and the thread to open. A tap that launched the app arrives
    /// before the screen sets this: it waits here and goes as soon as it's set.
    var onOpen: ((String?, UUID) -> Void)? {
        didSet {
            guard let onOpen, let tap = pendingOpen else { return }
            pendingOpen = nil
            onOpen(tap.server, tap.thread)
        }
    }
    private var pendingOpen: (server: String?, thread: UUID)?

    /// iOS hands a launching tap only to a delegate set before the app finishes launching (the app delegate does it).
    func becomeDelegate() {
        UNUserNotificationCenter.current().delegate = self
    }

    /// Asks once for permission and registers with APNs (each launch: the token can change).
    func start() {
        let center = UNUserNotificationCenter.current()
        if center.delegate !== self { center.delegate = self }
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            Task { @MainActor in UIApplication.shared.registerForRemoteNotifications() }
        }
    }

    func didRegister(_ deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        guard hex != token else { return }
        token = hex
        UserDefaults.standard.set(hex, forKey: "apnsAlertToken")
        onToken?()
    }

    // Shown while the app is open too (it may come from another host than the one on screen).
    // The completion-handler forms, answered on the main thread: with the async ones iOS completes the tap from a
    // background thread, and UIKit aborts the app (it snapshots the screen there, which only the main thread may do).
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        nonisolated(unsafe) let done = completionHandler
        DispatchQueue.main.async { done([.banner, .sound, .list]) }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let thread = (info["threadId"] as? String).flatMap(UUID.init(uuidString:))
        let server = info["serverId"] as? String
        nonisolated(unsafe) let done = completionHandler
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                if let thread { self.open(server, thread) }
            }
            done()
        }
    }
}

extension PushNotifications {
    fileprivate func open(_ server: String?, _ thread: UUID) {
        if let onOpen { onOpen(server, thread) } else { pendingOpen = (server, thread) }
    }
}

/// Receives the APNs token (SwiftUI apps get it through an app delegate), and becomes the notifications' delegate
/// while launching, so a tap that opened the app isn't lost.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        PushNotifications.shared.becomeDelegate()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in PushNotifications.shared.didRegister(deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {}
}

/// Notifications made on this iPhone, without an APNs key: when a host's state says something waits for you (the
/// orchestrator writes to you, a deletion it passes on, a permission an agent asks for). They go out while the
/// app is connected: open, a few seconds after you leave it, and when iOS wakes it to check in the background.
/// A host with its own APNs key sends these itself, so then this stays quiet.
final class LocalAlerts {
    static let shared = LocalAlerts()

    /// What was already notified, per host: «a|thread» → the attention's time, «p|thread» → a permission asked.
    private var seen: [String: [String: Double]] = UserDefaults.standard.dictionary(forKey: "localAlertsSeen") as? [String: [String: Double]] ?? [:]

    private static let titles = [
        "pedir": String(localized: "The orchestrator asks you for something"), "orquestador": String(localized: "The orchestrator writes to you"),
        "guard": String(localized: "A permission is waiting for your decision"), "fin": String(localized: "Goal reached"),
        "pausa": String(localized: "Team paused"), "parado": String(localized: "The team has stopped"),
        "presupuesto": String(localized: "Team budget exceeded"), "resumen": String(localized: "Daily team summary"), "auditoria": String(localized: "Team audit"),
    ]

    /// The Notifications switch of the host each kind of attention belongs to.
    private static let groups = ["pedir": "pedir", "guard": "permiso", "parado": "parado", "pausa": "parado", "auditoria": "auditoria"]

    /// Looks at a host's snapshot and notifies what is new. `open`: the thread on screen (not notified).
    func check(_ snapshot: RemoteSnapshot, serverId: String, open: UUID?) {
        if snapshot.hostPush?.configured == true { return }
        let first = seen[serverId] == nil
        // A host that knows <relevo:pedir> says when you're needed: only that and the permissions passed on to you
        // (a member's own permission goes to the orchestrator first). Older hosts: everything, as before.
        let asks = snapshot.hostFeatures?.contains("askUser") == true
        // A host with Notifications switches: what you turned on there (Settings), and nothing else.
        let kinds = snapshot.hostFeatures?.contains("notifyKinds") == true ? snapshot.hostSettings?.notify ?? [:] : nil
        let wanted: (RemoteThreadSummary) -> Bool = { thread in
            guard asks else { return true }
            let kind = thread.attention?.kind ?? ""
            guard let kinds else { return ["pedir", "guard"].contains(kind) }
            return LocalAlerts.groups[kind].map { kinds[$0] == true } ?? false
        }
        let approvals: (RemoteThreadSummary) -> Bool = { thread in
            thread.needsApproval && (!asks || thread.team == nil || thread.team?.role == .orchestrator) && kinds?["permiso"] != false
        }
        var mine = seen[serverId] ?? [:]
        var alive = Set<String>()
        for thread in snapshot.threads {
            let id = thread.id.uuidString
            let who = thread.team.map { $0.name } ?? thread.title
            if let attention = thread.attention, wanted(thread) {
                let key = "a|\(id)", at = attention.at?.timeIntervalSince1970 ?? 1
                alive.insert(key)
                if (mine[key] ?? 0) < at {
                    mine[key] = at
                    if thread.needsApproval { mine["p|\(id)"] = at; alive.insert("p|\(id)") }
                    if !first, thread.id != open {
                        post(title: Self.titles[attention.kind] ?? String(localized: "\(who) needs you"), subtitle: thread.title,
                             body: attention.text ?? String(localized: "Open it to see it"), serverId: serverId, threadId: thread.id)
                    }
                    continue
                }
            }
            if approvals(thread) {
                let key = "p|\(id)"
                alive.insert(key)
                if mine[key] == nil {
                    mine[key] = Date().timeIntervalSince1970
                    if !first, thread.id != open {
                        post(title: String(localized: "\(who) is waiting for your permission"), subtitle: thread.title,
                             body: thread.preview ?? String(localized: "Open it to answer"), serverId: serverId, threadId: thread.id)
                    }
                }
            }
        }
        // What no longer waits is forgotten: the next time it does, it is notified again.
        mine = mine.filter { alive.contains($0.key) }
        guard mine != seen[serverId] || first else { return }
        seen[serverId] = mine
        UserDefaults.standard.set(seen, forKey: "localAlertsSeen")
    }

    /// One per thread: a new one replaces the thread's earlier notification (same identifier) instead of piling up.
    private func post(title: String, subtitle: String, body: String, serverId: String, threadId: UUID) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = String(body.prefix(240))
        content.sound = .default
        content.threadIdentifier = threadId.uuidString
        content.userInfo = ["threadId": threadId.uuidString, "serverId": serverId]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "relevo|\(serverId)|\(threadId.uuidString)", content: content, trigger: nil))
    }

    /// With the app on screen: this host's notifications that no longer wait for you go away from the Notification
    /// Center (the thread you have open, or one where nothing waits any more), so they don't pile up there.
    func prune(_ snapshot: RemoteSnapshot, serverId: String, open: UUID?) {
        let waiting = Set(snapshot.threads.filter { $0.id != open && ($0.attention != nil || $0.needsApproval) }.map(\.id))
        UNUserNotificationCenter.current().getDeliveredNotifications { delivered in
            let gone = delivered.filter { notification in
                let info = notification.request.content.userInfo
                guard info["serverId"] as? String == serverId,
                      let thread = (info["threadId"] as? String).flatMap(UUID.init(uuidString:)) else { return false }
                return !waiting.contains(thread)
            }.map(\.request.identifier)
            if !gone.isEmpty { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: gone) }
        }
    }
}
