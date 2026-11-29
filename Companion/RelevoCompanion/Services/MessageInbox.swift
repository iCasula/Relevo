import Foundation
import RelevoProtocol

/// What the host sends, decoded off the main thread and handed to the app in batches.
///
/// While a team works, the host sends a snapshot change a few times a second and the open thread's changes
/// even more often. Each snapshot change means rebuilding and decoding the whole snapshot (~200 KB with a
/// team), and each one applied redraws the lists and the transcript. Done on the main thread, that queued
/// everything else behind it: your own message took seconds to show. Here they're decoded in the background
/// and merged while they wait (only the newest snapshot; one patch per thread with every changed item), and
/// the app gets them at most a few times a second. Anything else (a reply, a toast) goes straight away.
nonisolated final class MessageInbox: @unchecked Sendable {
    /// How often, at most, the lists and the open thread are redrawn with what arrived.
    static let interval: TimeInterval = 0.3

    private let queue = DispatchQueue(label: "app.relevo.companion.inbox", qos: .userInitiated)
    private var tracker = SnapshotPatch.Tracker()
    private var pending: [ServerMessage] = []
    private var generation = 0
    private var flushScheduled = false
    private var lastFlush = Date.distantPast
    private let deliver: @Sendable (_ generation: Int, _ messages: [ServerMessage]) -> Void

    /// `deliver` runs on the main thread.
    init(deliver: @escaping @Sendable (_ generation: Int, _ messages: [ServerMessage]) -> Void) {
        self.deliver = deliver
    }

    /// A new connection: the host starts again with a whole snapshot, and nothing of the old one is delivered.
    func reset() -> Int {
        queue.sync {
            generation += 1
            tracker.reset()
            pending = []
            return generation
        }
    }

    func push(_ data: Data, generation: Int) {
        queue.async { [self] in
            guard generation == self.generation,
                  let data = tracker.resolve(data),
                  let message = try? CompanionCoding.decode(ServerMessage.self, from: data) else { return }
            add(message)
            schedule(urgent: !Self.frequent(message))
        }
    }

    /// The messages that come often and only update what's on screen: they can wait a moment and be merged.
    private static func frequent(_ message: ServerMessage) -> Bool {
        switch message {
        case .snapshot, .threadPatch, .activity: true
        default: false
        }
    }

    private func add(_ message: ServerMessage) {
        switch message {
        case .snapshot:
            pending.removeAll { if case .snapshot = $0 { true } else { false } }
            pending.append(message)
        case .activity:
            pending.removeAll { if case .activity = $0 { true } else { false } }
            pending.append(message)
        case .thread(let thread):
            // The whole transcript replaces whatever was waiting for that thread.
            pending.removeAll { Self.threadId(of: $0) == thread.id }
            pending.append(message)
        case .threadPatch(let patch):
            // Into the newest waiting transcript or patch of that thread; if none, it waits as it is.
            if let i = pending.lastIndex(where: { Self.threadId(of: $0) == patch.id }) {
                switch pending[i] {
                case .thread(let thread): pending[i] = .thread(Self.apply(patch, to: thread))
                case .threadPatch(let earlier): pending[i] = .threadPatch(Self.merge(earlier, patch))
                default: pending.append(message)
                }
            } else {
                pending.append(message)
            }
        default:
            pending.append(message)
        }
    }

    private func schedule(urgent: Bool) {
        if flushScheduled && !urgent { return }
        let wait = urgent ? 0 : max(0, Self.interval - Date().timeIntervalSince(lastFlush))
        flushScheduled = true
        queue.asyncAfter(deadline: .now() + wait) { [self] in flush() }
    }

    private func flush() {
        flushScheduled = false
        guard !pending.isEmpty else { return }
        let batch = pending
        let generation = generation
        pending = []
        lastFlush = Date()
        let deliver = deliver
        DispatchQueue.main.async { deliver(generation, batch) }
    }

    // MARK: - Merging

    private static func threadId(of message: ServerMessage) -> UUID? {
        switch message {
        case .thread(let thread): thread.id
        case .threadPatch(let patch): patch.id
        default: nil
        }
    }

    /// Two patches of one thread as one: the later version of each item, the newest title and state.
    static func merge(_ earlier: RemoteThreadPatch, _ later: RemoteThreadPatch) -> RemoteThreadPatch {
        var merged = later
        merged.upserts = upserting(later.upserts, into: earlier.upserts)
        return merged
    }

    /// A patch applied to a whole transcript (as the app does when it arrives).
    static func apply(_ patch: RemoteThreadPatch, to thread: RemoteThread) -> RemoteThread {
        var next = thread
        next.items = upserting(patch.upserts, into: thread.items)
        next.title = patch.title
        next.totalItems = patch.totalItems
        next.runtime = patch.runtime
        return next
    }

    /// Items replaced where they are, new ones added at the end, in the order they came.
    static func upserting(_ updates: [RemoteItem], into items: [RemoteItem]) -> [RemoteItem] {
        var result = items
        var index = Dictionary(result.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { $1 })
        for item in updates {
            if let i = index[item.id] {
                result[i] = item
            } else {
                index[item.id] = result.count
                result.append(item)
            }
        }
        return result
    }
}
