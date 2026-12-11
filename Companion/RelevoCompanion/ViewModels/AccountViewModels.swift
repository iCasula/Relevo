import Foundation
import Observation
import RelevoProtocol
import VisionKit

@Observable
final class LimitsViewModel {
    let client: CompanionClient

    init(client: CompanionClient) {
        self.client = client
    }

    var accounts: [RemoteAccount] { (client.snapshot?.accounts ?? []).filter { $0.hidden != true } }
    var hasSnapshot: Bool { client.snapshot != nil }

    func refresh() async {
        client.send(.refreshUsage)
        try? await Task.sleep(for: .seconds(1.5))
    }
}

@Observable
final class SettingsViewModel {
    let client: CompanionClient
    var host: String
    var port: String

    init(client: CompanionClient) {
        self.client = client
        host = client.pairing?.host ?? ""
        port = client.pairing?.port.map(String.init) ?? ""
    }

    /// The address fields follow the host in use.
    func reloadAddress() {
        host = client.pairing?.host ?? ""
        port = client.pairing?.port.map(String.init) ?? ""
    }

    var hosts: [PairingInfo] { client.hosts }
    var activeHostId: String? { client.pairing?.serverId }
    func switchHost(to id: String) { client.switchHost(to: id) }

    var macName: String { client.snapshot?.macName ?? client.pairing?.name ?? "Mac" }

    /// The host's own program: its version, and its updates when it can install them on request.
    var hostVersion: String? { client.snapshot?.hostVersion }
    var hostUpdate: RemoteHostUpdate? { client.snapshot?.hostUpdate }
    var canUpdateHost: Bool { client.state == .connected && client.snapshot?.hostFeatures?.contains("hostUpdate") == true }
    func checkHostUpdate() { client.send(.hostUpdate(action: "check")) }
    func applyHostUpdate() { client.send(.hostUpdate(action: "apply")) }

    /// The host's Notifications switches (hosts that list "notifyKinds"): what it notifies you of.
    static let notifyKinds: [(id: String, title: String)] = [
        ("pedir", String(localized: "The orchestrator asks you for something")),
        ("permiso", String(localized: "An agent asks you something or needs your permission")),
        ("parado", String(localized: "The team has stopped")),
        ("hito", String(localized: "Milestones and sub-milestones reached")),
        ("auditoria", String(localized: "Periodic audit finished")),
        ("corte", String(localized: "Orchestrator turn cut short")),
    ]
    var canSetNotify: Bool { client.state == .connected && client.snapshot?.hostFeatures?.contains("notifyKinds") == true }
    /// What you just switched, until the host's next snapshot says the same (so the switch doesn't jump back).
    private var notifySent: [String: Bool] = [:]
    func notifies(_ kind: String) -> Bool { notifySent[kind] ?? client.snapshot?.hostSettings?.notify?[kind] ?? false }
    func setNotify(_ kind: String, _ on: Bool) {
        notifySent[kind] = on
        client.send(.setNotify(kind: kind, on: on))
    }
    /// Another host in use: its own switches.
    func reloadNotify() { notifySent = [:] }

    /// «Relevo suggests» on this host (nil: it can't be changed from the iPhone).
    var suggestMode: String? { client.state == .connected ? client.suggestMode : nil }
    func setSuggestMode(_ mode: String) { client.setSuggestMode(mode) }

    var liveActivitiesEnabled: Bool {
        get { client.liveActivities.isEnabled }
        set { client.liveActivities.isEnabled = newValue }
    }
    var systemAllowsLiveActivities: Bool { client.liveActivities.systemAllowsActivities }
    var state: CompanionClient.ConnectionState { client.state }
    var autoRelay: Bool { client.snapshot?.autoRelay ?? false }
    var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "–"
    }

    /// How the current connection reaches the Mac.
    var route: String? {
        guard client.state == .connected, let via = client.connectedVia else { return nil }
        return via == "red local" ? String(localized: "Local network") : via
    }

    /// The Mac's addresses this iPhone knows (they update by themselves on every connection).
    var knownAddresses: String? {
        guard let list = client.pairing?.addresses, !list.isEmpty else { return nil }
        return list.joined(separator: ", ")
    }

    var stateDescription: String {
        switch client.state {
        case .connected: String(localized: "Connected")
        case .connecting: String(localized: "Connecting…")
        case .offline(let reason): reason
        case .unpaired: String(localized: "Not paired")
        }
    }

    func saveAddress() {
        client.setManualAddress(host: host, port: UInt16(port.trimmingCharacters(in: .whitespaces)))
    }

    func reconnect() { client.reconnect() }
    func unpair() { client.unpair() }
}

@Observable
final class PairingViewModel {
    let client: CompanionClient
    var errorMessage: String?
    var isScanning = false

    init(client: CompanionClient) {
        self.client = client
    }

    var canScan: Bool { DataScannerViewController.isSupported && DataScannerViewController.isAvailable }

    /// Accepts a scanned code or pasted link (`relevocompanion://pair?...`).
    func handle(_ text: String?) {
        guard let text, let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              let info = PairingInfo(url: url) else {
            errorMessage = String(localized: "That link isn't a Relevo pairing code.")
            return
        }
        errorMessage = nil
        isScanning = false
        client.pair(with: info)
    }
}
