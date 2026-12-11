import BackgroundTasks
import Foundation
import Network
import Observation
import UIKit
import RelevoProtocol

/// Connection to Relevo on the Mac and the state it shares. Views never talk to the network directly:
/// view models read this state and send commands through it.
@Observable
final class CompanionClient {
    enum ConnectionState: Equatable {
        case unpaired
        case connecting
        case connected
        case offline(String)
    }

    /// The host in use: a Mac or a headless Relevo host (e.g. a home server).
    private(set) var pairing: PairingInfo?
    /// Every paired host; one is in use at a time.
    private(set) var hosts: [PairingInfo] = []
    private(set) var state: ConnectionState = .unpaired
    private(set) var snapshot: RemoteSnapshot?
    /// Transcripts of the threads opened on this device (the subscribed one is kept live).
    private(set) var threads: [UUID: RemoteThread] = [:]
    /// Messages you've sent that the host hasn't shown back yet, by thread: on screen at once, as “Sending…”.
    private(set) var outgoing: [UUID: [Outgoing]] = [:]
    /// What the Live Activity shows, as computed by the Mac.
    private(set) var activityState: RelevoActivityState?
    var toast: String?
    let liveActivities = LiveActivityController()

    @ObservationIgnored private var channel: MessageChannel?
    @ObservationIgnored private var isActive = false
    /// How the current connection reached the Mac ("red local" or an address).
    private(set) var connectedVia: String?
    @ObservationIgnored private var failures = 0
    @ObservationIgnored private var attempts: [MessageChannel] = []
    @ObservationIgnored private var attemptErrors: [NWError] = []
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    @ObservationIgnored private var subscribed: UUID?
    /// How many items to ask for when opening a thread: few, so it opens fast; more when you ask for them.
    static let firstItems = 120
    @ObservationIgnored private var itemLimits: [UUID: Int] = [:]
    /// Decodes what the host sends off the main thread and hands it over in batches (see MessageInbox).
    @ObservationIgnored private var inbox: MessageInbox!
    @ObservationIgnored private var inboxGeneration = 0
    @ObservationIgnored private var pendingCreations: [UUID: CheckedContinuation<UUID?, Never>] = [:]
    @ObservationIgnored private var pendingImages: [UUID: CheckedContinuation<Data?, Never>] = [:]
    @ObservationIgnored private var pendingUploads: [UUID: CheckedContinuation<Result<String, UploadError>, Never>] = [:]
    @ObservationIgnored private var pendingReplies: [UUID: CheckedContinuation<String?, Never>] = [:]
    /// «Relevo suggests» as you just set it, until the host's snapshot says the same (so the picker doesn't jump back).
    private var suggestModeSent: String?
    @ObservationIgnored private let imageCache = NSCache<NSString, NSData>()
    /// Connected for a moment without being on screen: right after you leave the app, or when iOS wakes it.
    @ObservationIgnored private var inBackground = false
    @ObservationIgnored private var lingerTask: Task<Void, Never>?
    @ObservationIgnored private var lastSnapshotAt = Date.distantPast
    @ObservationIgnored private var flushPending = false
    static let checkTask = "app.relevo.companion.check"

    init() {
        let stored = PairingStore.loadAll()
        hosts = stored.hosts
        pairing = hosts.first { $0.serverId == stored.active } ?? hosts.first
        state = pairing == nil ? .unpaired : .offline(String(localized: "Not connected"))
        loadOutbox()
        liveActivities.onRegistration = { [weak self] registration in
            guard let self, self.isConnected else { return }
            self.channel?.send(ClientMessage.registerLiveActivity(registration))
        }
        inbox = MessageInbox { [weak self] generation, messages in
            MainActor.assumeIsolated { self?.receive(messages, generation: generation) }
        }
    }

    var isConnected: Bool { state == .connected }

    /// Tells the connected host how to reach this iPhone (Live Activity and notification tokens).
    func sendRegistration() {
        guard isConnected else { return }
        channel?.send(ClientMessage.registerLiveActivity(liveActivities.registration))
    }

    // MARK: - Pairing

    /// Adds a host (or updates one paired again) and switches to it.
    func pair(with info: PairingInfo) {
        if let i = hosts.firstIndex(where: { $0.serverId == info.serverId }) { hosts[i] = info } else { hosts.append(info) }
        use(info)
    }

    /// Switches to another paired host: its threads, limits and Live Activity replace the current one's.
    func switchHost(to serverId: String) {
        guard serverId != pairing?.serverId, let info = hosts.first(where: { $0.serverId == serverId }) else { return }
        use(info)
    }

    private func use(_ info: PairingInfo) {
        if pairing?.serverId != info.serverId { liveActivities.endAll() }
        let changed = pairing?.serverId != info.serverId
        pairing = info
        snapshot = nil
        threads = [:]
        activityState = nil
        subscribed = nil
        suggestModeSent = nil
        persist()
        if changed { loadOutbox() }
        reconnect()
    }

    /// Saves a change to the host in use (address set by hand, addresses learnt from it).
    private func update(_ info: PairingInfo) {
        if let i = hosts.firstIndex(where: { $0.serverId == info.serverId }) { hosts[i] = info }
        pairing = info
        persist()
    }

    private func persist() {
        PairingStore.saveAll(hosts, active: pairing?.serverId)
    }

    /// Fixed address used when the host can't be found on the local network (e.g. through Tailscale).
    func setManualAddress(host: String?, port: UInt16?) {
        guard var info = pairing else { return }
        let trimmed = host?.trimmingCharacters(in: .whitespaces)
        info.host = trimmed?.isEmpty == false ? trimmed : nil
        info.port = port
        update(info)
        reconnect()
    }

    /// Forgets the host in use; the next paired one (if any) takes over.
    func unpair() {
        liveActivities.endAll()
        disconnect()
        hosts.removeAll { $0.serverId == pairing?.serverId }
        snapshot = nil
        threads = [:]
        activityState = nil
        if let next = hosts.first {
            pairing = next
            persist()
            reconnect()
            return
        }
        PairingStore.clear()
        pairing = nil
        state = .unpaired
    }

    // MARK: - Lifecycle

    /// Connected while the app is in the foreground, and a little after you leave it (what arrives then is
    /// notified); iOS suspends sockets in the background anyway.
    func setActive(_ active: Bool) {
        guard active != isActive else { return }
        isActive = active
        if active {
            lingerTask?.cancel()
            lingerTask = nil
            inBackground = false
            liveActivities.appDidEnterForeground()
            connect()
        } else {
            liveActivities.appDidLeaveForeground(pushReady: snapshot?.pushReady == true)
            Self.scheduleCheck()
            linger()
        }
    }

    /// Stays connected for the seconds iOS gives an app that leaves the screen.
    private func linger() {
        guard channel != nil || !attempts.isEmpty else { disconnect(); return }
        inBackground = true
        var task = UIBackgroundTaskIdentifier.invalid
        let finish = { [weak self] in
            guard let self, !self.isActive else { return }
            self.inBackground = false
            self.disconnect()
        }
        task = UIApplication.shared.beginBackgroundTask(withName: "relevo.linger") {
            finish()
            UIApplication.shared.endBackgroundTask(task)
        }
        lingerTask?.cancel()
        lingerTask = Task {
            try? await Task.sleep(for: .seconds(25))
            if !Task.isCancelled { finish() }
            UIApplication.shared.endBackgroundTask(task)
        }
    }

    /// Asks iOS to wake the app now and then to look for what waits for you (it decides when: from a quarter of
    /// an hour on, more often the more you use the app; never after you close it from the app switcher).
    static func scheduleCheck() {
        let request = BGAppRefreshTaskRequest(identifier: checkTask)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    /// iOS woke the app: connect, read the host's state (notifying what is new) and leave.
    func backgroundCheck() async {
        Self.scheduleCheck()
        guard !isActive, pairing != nil else { return }
        let start = Date()
        inBackground = true
        connect()
        while Date().timeIntervalSince(start) < 20, lastSnapshotAt < start, !isActive { try? await Task.sleep(for: .milliseconds(300)) }
        try? await Task.sleep(for: .milliseconds(300))
        guard !isActive else { return }
        inBackground = false
        disconnect()
    }

    func reconnect() {
        disconnect()
        failures = 0
        connect()
    }

    /// Tries every way to reach the Mac at once and keeps the first that answers: Bonjour on the same
    /// network, or one of its addresses through a VPN (WireGuard, Tailscale…), where Bonjour doesn't reach.
    private func connect() {
        guard isActive || inBackground, channel == nil, attempts.isEmpty, let pairing else { return }
        retryTask?.cancel()
        state = .connecting
        attemptErrors = []
        generation += 1
        let thisGeneration = generation
        for (endpoint, label) in pairing.endpoints {
            let parameters = CompanionTransport.parameters(secret: pairing.secret, identity: pairing.serverId)
            let attempt = MessageChannel(connection: NWConnection(to: endpoint, using: parameters))
            attempts.append(attempt)
            attempt.onStateChange = { [weak self, weak attempt] state in
                guard let self, let attempt, self.attempts.contains(where: { $0 === attempt }) else { return }
                switch state {
                case .ready: self.adopt(attempt, via: label)
                case .failed(let error): self.drop(attempt, error: error)
                case .waiting(let error):
                    // Refused or wrong key: this address won't work. Others (no route yet…) get until the timeout.
                    if case .tls = error { self.drop(attempt, error: error) }
                    if case .posix(let code) = error, code == .ECONNREFUSED { self.drop(attempt, error: error) }
                default: break
                }
            }
            attempt.onClose = { [weak self, weak attempt] in
                guard let self, let attempt, self.attempts.contains(where: { $0 === attempt }) else { return }
                self.drop(attempt, error: nil)
            }
            attempt.start()
        }

        // Bonjour lookups that never resolve and unroutable addresses just wait: give up after a few seconds.
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard let self, self.generation == thisGeneration else { return }
            if self.channel == nil, !self.attempts.isEmpty {
                for attempt in self.attempts { attempt.cancel() }
                self.attempts = []
                self.allAttemptsFailed()
            } else if self.channel != nil, self.state == .connecting {
                self.fail(String(localized: "The Mac isn't responding"))
            }
        }
    }

    private func adopt(_ winner: MessageChannel, via label: String) {
        for attempt in attempts where attempt !== winner { attempt.cancel() }
        attempts = []
        channel = winner
        connectedVia = label
        winner.onStateChange = { [weak self, weak winner] state in
            guard let self, let winner, self.channel === winner else { return }
            if case .failed(let error) = state { self.fail(Self.describe(error)) }
        }
        winner.onClose = { [weak self, weak winner] in
            guard let self, let winner, self.channel === winner else { return }
            self.fail(String(localized: "The Mac closed the connection"))
        }
        let generation = inbox.reset()
        inboxGeneration = generation
        winner.onMessage = { [inbox] data in inbox?.push(data, generation: generation) }
        winner.send(ClientMessage.hello(device: UIDevice.current.name, version: CompanionCoding.version, features: [SnapshotPatch.feature]))
        if let subscribed { winner.send(ClientMessage.subscribe(threadId: subscribed, limit: itemLimit(subscribed))) }
    }

    private func drop(_ attempt: MessageChannel, error: NWError?) {
        attempt.cancel()
        attempts.removeAll { $0 === attempt }
        if let error { attemptErrors.append(error) }
        if attempts.isEmpty, channel == nil { allAttemptsFailed() }
    }

    /// The most telling reason among the attempts: a wrong key beats a refused connection beats "not found".
    private func allAttemptsFailed() {
        let reason: String
        if let tls = attemptErrors.first(where: { if case .tls = $0 { true } else { false } }) {
            reason = Self.describe(tls)
        } else if let refused = attemptErrors.first(where: { if case .posix(.ECONNREFUSED) = $0 { true } else { false } }) {
            reason = Self.describe(refused)
        } else {
            reason = (pairing?.endpoints.count ?? 0) > 1 ? String(localized: "Can't reach the Mac (is it asleep or off the VPN?)") : String(localized: "Can't find the Mac on this network")
        }
        fail(reason)
    }

    private func disconnect() {
        retryTask?.cancel()
        for attempt in attempts { attempt.cancel() }
        attempts = []
        channel?.cancel()
        channel = nil
        connectedVia = nil
        if pairing != nil, state != .unpaired { state = .offline(String(localized: "Not connected")) }
        for continuation in pendingCreations.values { continuation.resume(returning: nil) }
        pendingCreations.removeAll()
        for continuation in pendingImages.values { continuation.resume(returning: nil) }
        pendingImages.removeAll()
        for continuation in pendingUploads.values { continuation.resume(returning: .failure(UploadError(String(localized: "The connection was lost")))) }
        pendingUploads.removeAll()
    }

    private func fail(_ reason: String) {
        channel?.cancel()
        channel = nil
        connectedVia = nil
        state = .offline(reason)
        guard isActive, pairing != nil else { return }
        failures += 1
        let delay = min(20, 1.5 * pow(2, Double(min(failures - 1, 4))))
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            self?.connect()
        }
    }

    /// The Mac's current addresses, so the next connection through a VPN knows where to go.
    private func learn(addresses: [String], port: UInt16) {
        guard var info = pairing else { return }
        let sorted = addresses.sorted()
        // A port typed by hand (e.g. a forwarded one) stays; otherwise follow the Mac's.
        let newPort = info.host == nil ? port : info.port
        guard info.addresses != sorted || info.port != newPort else { return }
        info.addresses = sorted
        info.port = newPort
        update(info)
    }

    private static func describe(_ error: NWError) -> String {
        switch error {
        case .tls: String(localized: "The Mac doesn't recognize this iPhone. Scan the code again in Settings › iPhone.")
        case .dns: String(localized: "Can't find the Mac on this network")
        case .posix(let code) where code == .ECONNREFUSED: String(localized: "The Mac isn't accepting connections (is it turned on in Settings › iPhone?)")
        default: String(localized: "No connection to the Mac")
        }
    }

    // MARK: - Messages

    private func receive(_ messages: [ServerMessage], generation: Int) {
        guard generation == inboxGeneration else { return }   // from a connection already gone
        for message in messages { receive(message) }
    }

    private func receive(_ message: ServerMessage) {
        switch message {
        case .welcome:
            state = .connected
            failures = 0
            channel?.send(ClientMessage.registerLiveActivity(liveActivities.registration))
            flushPending = true
        case .addresses(let hosts, let port):
            learn(addresses: hosts, port: port)
        case .snapshot(let snapshot):
            self.snapshot = snapshot
            if suggestModeSent == snapshot.hostSettings?.suggestMode { suggestModeSent = nil }
            // What waited for the connection goes once the host says what it can do (acknowledging, or not).
            if flushPending { flushPending = false; flushOutbox() }
            lastSnapshotAt = Date()
            if let serverId = pairing?.serverId {
                LocalAlerts.shared.check(snapshot, serverId: serverId, open: isActive ? subscribed : nil)
                if isActive { LocalAlerts.shared.prune(snapshot, serverId: serverId, open: subscribed) }
            }
        case .thread(let thread):
            threads[thread.id] = thread
            confirmOutgoing(thread.id)
        case .threadPatch(let patch):
            apply(patch)
            confirmOutgoing(patch.id)
        case .created(let requestId, let threadId):
            pendingCreations.removeValue(forKey: requestId)?.resume(returning: threadId)
        case .toast(let text):
            toast = text
        case .image(let requestId, let data, let error):
            if data == nil, let error { toast = error }
            pendingImages.removeValue(forKey: requestId)?.resume(returning: data)
        case .reply(let requestId, let ok, _, let error) where pendingReplies[requestId] != nil:
            pendingReplies.removeValue(forKey: requestId)?.resume(returning: ok ? nil : error ?? String(localized: "It couldn't be done"))
        case .reply(let requestId, _, _, _) where pendingUploads[requestId] == nil && acknowledged(requestId):
            break
        case .reply(let requestId, let ok, let path, let error):
            let result: Result<String, UploadError> = ok ? path.map { .success($0) } ?? .failure(UploadError(String(localized: "The host didn't give the path"))) : .failure(UploadError(error ?? String(localized: "Couldn't upload it")))
            pendingUploads.removeValue(forKey: requestId)?.resume(returning: result)
        case .activity(let activity):
            activityState = activity
            liveActivities.apply(activity, macName: snapshot?.macName ?? pairing?.name ?? "Mac")
        }
    }

    private func apply(_ patch: RemoteThreadPatch) {
        guard let thread = threads[patch.id] else { return }   // the full transcript always arrives first
        threads[patch.id] = MessageInbox.apply(patch, to: thread)
    }

    func send(_ message: ClientMessage) {
        guard isConnected, let channel else {
            toast = String(localized: "No connection to the Mac")
            return
        }
        channel.send(message)
    }

    // MARK: - Your messages, before the host shows them

    struct Outgoing: Identifiable, Hashable, Codable {
        let id: UUID
        let threadId: UUID
        var text: String
        let date: Date
        /// Your messages and the queued ones already in the thread when you sent it: a new one is this one.
        var known: Set<String>
        var ask: Int?
        var now: Bool
        /// When it went out on a connection (nil: no connection yet, it goes when there is one).
        var sentAt: Date?
        /// The host said it has it (hosts that list "sendAck").
        var acked = false
        var tries = 0
    }

    /// Hosts that acknowledge each message by its id and take a repeated one only once: an unacknowledged
    /// message can then be sent again safely (the connection may have died under it).
    var acksMessages: Bool { snapshot?.hostFeatures?.contains("sendAck") == true }

    /// Sends a message and shows it straight away. Without a connection it waits, saved on this iPhone, and goes
    /// as soon as the host is back; it leaves the screen when the host shows it back (in the transcript or in the queue).
    func sendMessage(threadId: UUID, text: String, now: Bool = false, ask: Int? = nil) {
        guard pairing != nil else {
            toast = String(localized: "No host is paired")
            return
        }
        var mine = Outgoing(id: UUID(), threadId: threadId, text: text, date: Date(), known: shown(in: threadId), ask: ask, now: now)
        if isConnected { transmit(&mine) } else { toast = String(localized: "No connection: it will be sent as soon as it's back") }
        outgoing[threadId, default: []].append(mine)
        saveOutbox()
    }

    /// Puts it on the connection and looks again in a while: unacknowledged, it goes again (once the host
    /// takes repeats only once); with an older host, it leaves the screen after a minute as before.
    private func transmit(_ message: inout Outgoing) {
        guard let channel else { return }
        // Written offline: what the thread holds now is what it held "before" it.
        if message.sentAt == nil { message.known = shown(in: message.threadId) }
        channel.send(message.now
            ? ClientMessage.sendNow(threadId: message.threadId, text: message.text, ask: message.ask, id: message.id)
            : ClientMessage.send(threadId: message.threadId, text: message.text, ask: message.ask, id: message.id))
        message.sentAt = Date()
        message.tries += 1
        let id = message.id, threadId = message.threadId
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(20))
            self?.recheck(id, in: threadId)
        }
    }

    private func recheck(_ id: UUID, in threadId: UUID) {
        guard let i = outgoing[threadId]?.firstIndex(where: { $0.id == id }), var message = outgoing[threadId]?[i] else { return }
        if message.acked { return }
        if !acksMessages {
            // A host that doesn't acknowledge: as before, gone after a minute (it can't be sent twice safely).
            if let sent = message.sentAt, Date().timeIntervalSince(sent) >= 55 { dropOutgoing(id, in: threadId) }
            else { Task { [weak self] in try? await Task.sleep(for: .seconds(40)); self?.recheck(id, in: threadId) } }
            return
        }
        // No answer: the connection may be dead. Again (the host ignores a repeat), a few times; then it waits for the next connection.
        guard isConnected, message.tries < 4 else { return }
        transmit(&message)
        outgoing[threadId]?[i] = message
        saveOutbox()
    }

    /// The host has it: it stays as “Sending…” until the transcript shows it, at most a minute.
    private func acknowledged(_ id: UUID) -> Bool {
        for (threadId, list) in outgoing {
            guard let i = list.firstIndex(where: { $0.id == id }) else { continue }
            outgoing[threadId]?[i].acked = true
            saveOutbox()
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(60))
                self?.dropOutgoing(id, in: threadId)
            }
            return true
        }
        return false
    }

    /// On each new connection: what never went goes now; what went unacknowledged goes again if the host takes repeats once.
    private func flushOutbox() {
        for (threadId, list) in outgoing {
            for i in list.indices {
                var message = list[i]
                guard !message.acked, message.sentAt == nil || acksMessages else { continue }
                message.tries = 0
                transmit(&message)
                outgoing[threadId]?[i] = message
            }
        }
        saveOutbox()
    }

    /// Rewrites one still waiting for its connection (false: it has gone meanwhile).
    func editOutgoing(_ id: UUID, in threadId: UUID, text: String) -> Bool {
        guard let i = outgoing[threadId]?.firstIndex(where: { $0.id == id }), outgoing[threadId]?[i].sentAt == nil else { return false }
        outgoing[threadId]?[i].text = text
        saveOutbox()
        return true
    }

    /// Takes back a message still waiting for a connection.
    func discardOutgoing(_ id: UUID, in threadId: UUID) { dropOutgoing(id, in: threadId) }

    func outgoingMessage(_ id: UUID, in threadId: UUID) -> Outgoing? { outgoing[threadId]?.first { $0.id == id } }

    private func dropOutgoing(_ id: UUID, in threadId: UUID) {
        guard outgoing[threadId]?.contains(where: { $0.id == id }) == true else { return }
        outgoing[threadId]?.removeAll { $0.id == id }
        if outgoing[threadId]?.isEmpty == true { outgoing[threadId] = nil }
        saveOutbox()
    }

    /// Saved per host, so a message written without connection survives closing the app (for two days).
    private func saveOutbox() {
        guard let serverId = pairing?.serverId else { return }
        let all = outgoing.values.flatMap { $0 }
        if all.isEmpty { UserDefaults.standard.removeObject(forKey: "outbox.\(serverId)"); return }
        if let data = try? JSONEncoder().encode(all) { UserDefaults.standard.set(data, forKey: "outbox.\(serverId)") }
    }

    private func loadOutbox() {
        outgoing = [:]
        guard let serverId = pairing?.serverId, let data = UserDefaults.standard.data(forKey: "outbox.\(serverId)"),
              let all = try? JSONDecoder().decode([Outgoing].self, from: data) else { return }
        for var message in all where Date().timeIntervalSince(message.date) < 2 * 86_400 {
            // Acknowledged ones were already in the host; the rest wait for the connection.
            if message.acked { continue }
            message.tries = 0
            outgoing[message.threadId, default: []].append(message)
        }
    }

    /// Ids of your messages in the thread and in its queue.
    private func shown(in threadId: UUID) -> Set<String> {
        guard let thread = threads[threadId] else { return [] }
        let mine = thread.items.filter { $0.kind == .user && $0.from == nil }.map(\.id)
        let queued = (thread.runtime.queued ?? []).map(\.id.uuidString)
        return Set(mine + queued)
    }

    /// Each new message of yours the host shows confirms the oldest one still waiting.
    private func confirmOutgoing(_ threadId: UUID) {
        guard let waiting = outgoing[threadId], !waiting.isEmpty else { return }
        let now = shown(in: threadId)
        var used = Set<String>()
        let still = waiting.filter { mine in
            // One still waiting for a connection can't be in the thread yet.
            guard mine.sentAt != nil, let echo = now.subtracting(mine.known).subtracting(used).first else { return true }
            used.insert(echo)
            return false
        }
        if still.count != waiting.count {
            outgoing[threadId] = still.isEmpty ? nil : still
            saveOutbox()
        }
    }

    /// Streams this thread's transcript while it is on screen.
    func subscribe(_ threadId: UUID?) {
        subscribed = threadId
        if isConnected { channel?.send(ClientMessage.subscribe(threadId: threadId, limit: threadId.flatMap(itemLimit))) }
    }

    /// The host can send fewer items when a thread opens, and more on request.
    var takesItemLimit: Bool { snapshot?.hostFeatures?.contains("subscribeLimit") == true }

    private func itemLimit(_ threadId: UUID) -> Int? {
        takesItemLimit ? itemLimits[threadId] ?? Self.firstItems : nil
    }

    /// The thread on screen with more of its earlier messages (the host sends the transcript again).
    func loadEarlier(_ threadId: UUID) {
        guard takesItemLimit, subscribed == threadId else { return }
        let shown = threads[threadId]?.items.count ?? Self.firstItems
        itemLimits[threadId] = shown + 300
        subscribe(threadId)
    }

    func unsubscribe(_ threadId: UUID) {
        guard subscribed == threadId else { return }
        subscribe(nil)
    }

    func createThread(in projectId: UUID) async -> UUID? {
        guard isConnected else {
            toast = String(localized: "No connection to the Mac")
            return nil
        }
        let requestId = UUID()
        return await withCheckedContinuation { continuation in
            pendingCreations[requestId] = continuation
            channel?.send(ClientMessage.newThread(projectId: projectId, requestId: requestId))
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(6))
                self?.pendingCreations.removeValue(forKey: requestId)?.resume(returning: nil)
            }
        }
    }

    /// An image the thread mentions, from the Mac (JPEG, downscaled to `maxPixel`). Cached per size.
    func fetchImage(threadId: UUID, path: String, maxPixel: Int) async -> Data? {
        let key = "\(maxPixel)|\(path)" as NSString
        if let cached = imageCache.object(forKey: key) { return cached as Data }
        guard isConnected else { return nil }
        let requestId = UUID()
        let data: Data? = await withCheckedContinuation { continuation in
            pendingImages[requestId] = continuation
            channel?.send(ClientMessage.fetchImage(requestId: requestId, threadId: threadId, path: path, maxPixel: maxPixel))
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(20))
                self?.pendingImages.removeValue(forKey: requestId)?.resume(returning: nil)
            }
        }
        if let data { imageCache.setObject(data as NSData, forKey: key) }
        return data
    }

    /// The host renews an agent's session when you ask (Relevo hosts from 0.7.60).
    var renewsOnRequest: Bool { snapshot?.hostFeatures?.contains("renewNow") == true }
    var startsCleanSessions: Bool { snapshot?.hostFeatures?.contains("cleanSession") == true }

    /// The host keeps images for the agent (Relevo hosts; the Mac app doesn't).
    var acceptsImages: Bool { snapshot?.hostFeatures?.contains("attachments") == true }
    /// Your messages waiting in the queue can be rewritten.
    var editsQueue: Bool { snapshot?.hostFeatures?.contains("editQueued") == true }
    /// The orchestrator's requests to you are pinned, and can be answered, done or dropped one by one.
    var pinsAsks: Bool { snapshot?.hostFeatures?.contains("teamAsks") == true }
    /// Threads and projects can be hidden in the list, and shown again.
    var hidesItems: Bool { snapshot?.hostFeatures?.contains("hideItems") == true }

    struct UploadError: Error {
        let message: String
        init(_ message: String) { self.message = message }
    }

    /// Sends an image to the host, which keeps it for the agent: its path there, which the message names.
    func uploadImage(threadId: UUID, name: String, data: Data) async -> Result<String, UploadError> {
        guard isConnected, let channel else { return .failure(UploadError(String(localized: "No connection to the host"))) }
        let requestId = UUID()
        return await withCheckedContinuation { continuation in
            pendingUploads[requestId] = continuation
            channel.send(ClientMessage.uploadImage(requestId: requestId, threadId: threadId, name: name, data: data))
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(90))
                self?.pendingUploads.removeValue(forKey: requestId)?.resume(returning: .failure(UploadError(String(localized: "The host didn't respond"))))
            }
        }
    }

    /// Sends a request the host answers with `reply`: nil when it was done, or why not.
    func request(timeout: Duration = .seconds(30), _ message: (UUID) -> ClientMessage) async -> String? {
        guard isConnected, let channel else { return String(localized: "No connection to the host") }
        let requestId = UUID()
        return await withCheckedContinuation { continuation in
            pendingReplies[requestId] = continuation
            channel.send(message(requestId))
            Task { [weak self] in
                try? await Task.sleep(for: timeout)
                self?.pendingReplies.removeValue(forKey: requestId)?.resume(returning: String(localized: "The host didn't respond"))
            }
        }
    }

    // MARK: - Settings of the host in use

    /// «Relevo suggests» while you type ("off", "suggest", "auto"); nil when the host doesn't let the iPhone change it.
    var suggestMode: String? { suggestModeSent ?? snapshot?.hostSettings?.suggestMode }

    func setSuggestMode(_ mode: String) {
        guard isConnected else { toast = String(localized: "No connection to the host"); return }
        suggestModeSent = mode
        send(.setSettings(settings: RemoteSettingsChange(suggestMode: mode)))
    }

    // MARK: - Lists

    /// Threads can be dragged into your own order, kept on the host for every client.
    var ordersThreads: Bool { snapshot?.hostFeatures?.contains("threadOrder") == true }

    /// Saves the order of a project's threads (an empty list: newest first again), and shows it here at once.
    func reorderThreads(in projectId: UUID, _ ids: [UUID]) {
        guard isConnected, var snapshot else { toast = String(localized: "No connection to the host"); return }
        for i in snapshot.threads.indices where snapshot.threads[i].projectId == projectId {
            if let at = ids.firstIndex(of: snapshot.threads[i].id) { snapshot.threads[i].order = at } else if ids.isEmpty { snapshot.threads[i].order = nil }
        }
        self.snapshot = snapshot
        send(.reorderThreads(projectId: projectId, threadIds: ids))
    }

    // MARK: - Lookups

    func account(_ id: UUID?) -> RemoteAccount? {
        guard let id else { return nil }
        return snapshot?.accounts.first { $0.id == id }
    }

    func project(_ id: UUID?) -> RemoteProject? {
        guard let id else { return nil }
        return snapshot?.projects.first { $0.id == id }
    }

    var pendingApprovals: Int { snapshot?.threads.filter(\.needsApproval).count ?? 0 }
}
