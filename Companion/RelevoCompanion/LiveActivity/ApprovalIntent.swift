import ActivityKit
import AppIntents
import Foundation
import Network
import RelevoProtocol

/// "Allow" / "Deny" on the Live Activity. As a `LiveActivityIntent` it runs in the app's process
/// (launched in the background if needed), which sends the answer to the Mac over a one-off connection.
struct ApprovalIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Answer a permission request"
    static let isDiscoverable = false

    @Parameter(title: "Thread") var threadId: String
    @Parameter(title: "Permission") var itemId: String
    @Parameter(title: "Option") var optionId: String

    init() {}

    init(threadId: UUID, itemId: String, optionId: String) {
        self.threadId = threadId.uuidString
        self.itemId = itemId
        self.optionId = optionId
    }

    func perform() async throws -> some IntentResult {
        guard let id = UUID(uuidString: threadId) else { return .result() }
        try await QuickCommand.send(.approve(threadId: id, itemId: itemId, optionId: optionId))
        // Show the answer right away; the Mac's next update confirms what the agent does next.
        for activity in Activity<RelevoActivityAttributes>.activities where activity.content.state.approval?.itemId == itemId {
            var state = activity.content.state
            state.phase = .working
            state.approval = nil
            state.statusLine = String(localized: "Answer sent to the Mac")
            state.updatedAt = Date().timeIntervalSince1970
            await ActivityUpdater.update(id: activity.id, content: ActivityContent(state: state, staleDate: nil))
        }
        return .result()
    }
}

/// Connects to the paired Mac just long enough to deliver one command.
@MainActor
enum QuickCommand {
    enum Failure: LocalizedError {
        case unpaired, unreachable
        var errorDescription: String? {
            switch self {
            case .unpaired: String(localized: "This iPhone isn't paired with any Mac")
            case .unreachable: String(localized: "Can't reach the Mac. Open Relevo to reconnect.")
            }
        }
    }

    static func send(_ message: ClientMessage) async throws {
        guard let pairing = PairingStore.load() else { throw Failure.unpaired }
        // Every route at once (Bonjour, the Mac's addresses through a VPN…); the first to deliver wins.
        // The Mac ignores a repeated answer to a permission that's already settled.
        let attempts = pairing.endpoints.map { OneShot(message: message, endpoint: $0.endpoint, pairing: pairing) }
        attempts.forEach { $0.start() }
        let deadline = Date().addingTimeInterval(6)
        while Date() < deadline, !attempts.contains(where: { $0.result == true }), !attempts.allSatisfy({ $0.result == false }) {
            try? await Task.sleep(for: .milliseconds(100))
        }
        let delivered = attempts.contains { $0.result == true }
        attempts.forEach { $0.finish() }
        if !delivered { throw Failure.unreachable }
    }
}

/// hello → wait for welcome → send the command; `result` says whether it got through.
@MainActor
private final class OneShot {
    private let channel: MessageChannel
    private(set) var result: Bool?

    init(message: ClientMessage, endpoint: NWEndpoint, pairing: PairingInfo) {
        let parameters = CompanionTransport.parameters(secret: pairing.secret, identity: pairing.serverId)
        channel = MessageChannel(connection: NWConnection(to: endpoint, using: parameters))
        channel.onStateChange = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready: self.channel.send(ClientMessage.hello(device: "Relevo · Live Activity", version: CompanionCoding.version))
            case .failed: self.result = false
            default: break
            }
        }
        channel.onMessage = { [weak self] data in
            guard let self, case .welcome? = try? CompanionCoding.decode(ServerMessage.self, from: data) else { return }
            self.channel.send(message)
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(500))   // let the message leave before closing
                self?.result = true
            }
        }
    }

    func start() { channel.start() }

    func finish() { channel.cancel() }
}
