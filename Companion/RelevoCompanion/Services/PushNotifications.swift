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
    /// A notification was tapped: the host (serverId) and the thread to open.
    var onOpen: ((String?, UUID) -> Void)?

    /// Asks once for permission and registers with APNs (each launch: the token can change).
    func start() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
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
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        guard let raw = info["threadId"] as? String, let id = UUID(uuidString: raw) else { return }
        let server = info["serverId"] as? String
        await MainActor.run { self.onOpen?(server, id) }
    }
}

/// Receives the APNs token (SwiftUI apps get it through an app delegate).
final class AppDelegate: NSObject, UIApplicationDelegate {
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
        "pedir": "El orquestador te pide algo", "orquestador": "El orquestador te escribe", "guard": "Un permiso espera tu decisión", "fin": "Objetivo cumplido",
        "pausa": "Equipo en pausa", "parado": "El equipo está parado", "presupuesto": "Presupuesto del equipo superado", "resumen": "Resumen del día del equipo",
    ]

    /// Looks at a host's snapshot and notifies what is new. `open`: the thread on screen (not notified).
    func check(_ snapshot: RemoteSnapshot, serverId: String, open: UUID?) {
        if snapshot.hostPush?.configured == true { return }
        let first = seen[serverId] == nil
        // A host that knows <relevo:pedir> says when you're needed: only that and the permissions passed on to you
        // (a member's own permission goes to the orchestrator first). Older hosts: everything, as before.
        let asks = snapshot.hostFeatures?.contains("askUser") == true
        let wanted: (RemoteThreadSummary) -> Bool = { thread in
            guard asks else { return true }
            return ["pedir", "guard"].contains(thread.attention?.kind ?? "")
        }
        let approvals: (RemoteThreadSummary) -> Bool = { thread in
            thread.needsApproval && (!asks || thread.team == nil || thread.team?.role == .orchestrator)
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
                        post(id: key + "|\(at)", title: Self.titles[attention.kind] ?? "\(who) te necesita", subtitle: thread.title,
                             body: attention.text ?? "Ábrelo para verlo", serverId: serverId, threadId: thread.id)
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
                        post(id: key + "|\(Int(Date().timeIntervalSince1970))", title: "\(who) espera tu permiso", subtitle: thread.title,
                             body: thread.preview ?? "Ábrelo para responder", serverId: serverId, threadId: thread.id)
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

    private func post(id: String, title: String, subtitle: String, body: String, serverId: String, threadId: UUID) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = String(body.prefix(240))
        content.sound = .default
        content.threadIdentifier = threadId.uuidString
        content.userInfo = ["threadId": threadId.uuidString, "serverId": serverId]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }
}
