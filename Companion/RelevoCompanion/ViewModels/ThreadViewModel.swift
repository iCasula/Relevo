import Foundation
import Observation
import RelevoProtocol
import RelevoMarkdown
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

/// One conversation: its live transcript from the Mac, the composer and every action on it.
@Observable
final class ThreadViewModel {
    let client: CompanionClient
    let threadId: UUID

    var draft = "" {
        didSet { if draft != oldValue { scheduleDraftSync() } }
    }
    /// Tool and reasoning rows the user opened, by item id (groups use their first item's id).
    var expanded = Set<String>()
    /// Show every tool call, or fold each run of them into one summary row (default on iPhone: folded).
    var showTools = UserDefaults.standard.object(forKey: "showTools") != nil && UserDefaults.standard.bool(forKey: "showTools") {
        didSet { UserDefaults.standard.set(showTools, forKey: "showTools") }
    }

    /// Consecutive tool calls (and reasoning) shown as one row while tools are hidden.
    struct ActivityGroup: Identifiable, Hashable {
        let items: [RemoteItem]
        var id: String { "group:" + (items.first?.id ?? "") }
        var tools: [RemoteItem] { items.filter { $0.kind == .tool } }
        var failed: Int { tools.filter { $0.toolState == .failed }.count }
        var isRunning: Bool { tools.contains { $0.toolState == .running } }

        /// "4 actions · Read, Edit, Bash"
        var summary: String {
            var names: [String] = []
            for tool in tools {
                let name = tool.toolName ?? tool.title?.split(separator: " ").first.map(String.init) ?? String(localized: "Tool")
                if !names.contains(name) { names.append(name) }
            }
            let count = tools.count == 1 ? String(localized: "1 action") : String(localized: "\(tools.count) actions")
            let list = names.prefix(3).joined(separator: ", ") + (names.count > 3 ? "…" : "")
            return list.isEmpty ? count : "\(count) · \(list)"
        }
    }

    enum Row: Identifiable {
        case item(RemoteItem)
        case group(ActivityGroup)

        var id: String {
            switch self {
            case .item(let item): item.id
            case .group(let group): group.id
            }
        }
    }

    @ObservationIgnored private var draftTask: Task<Void, Never>?

    init(client: CompanionClient, threadId: UUID) {
        self.client = client
        self.threadId = threadId
    }

    // MARK: - State

    var thread: RemoteThread? { client.threads[threadId] }
    var summary: RemoteThreadSummary? { client.snapshot?.threads.first { $0.id == threadId } }
    var title: String { thread?.title ?? summary?.title ?? String(localized: "Thread") }
    /// The team this thread belongs to (Relevo hosts).
    var team: RemoteTeam? {
        guard let id = summary?.team?.id else { return nil }
        return client.snapshot?.hostTeams?.first { $0.id == id }
    }
    /// What the orchestrator asked you to do and is still open: pinned above its chat (Relevo hosts with "teamAsks").
    var asks: [RemoteTeamAsk] {
        guard client.pinsAsks, summary?.team?.role == .orchestrator else { return [] }
        return team?.asks ?? []
    }
    /// The request your next message answers (P7); nil once it's gone (answered, done, dropped or withdrawn).
    var replyingTo: Int?
    var replyingAsk: RemoteTeamAsk? { replyingTo.flatMap { id in asks.first { $0.id == id } } }
    /// Bumped to put the cursor in the composer (on “Reply”).
    var focusRequest = 0

    func reply(to ask: RemoteTeamAsk) {
        replyingTo = ask.id
        focusRequest += 1
    }

    /// Done ("hecha") or dropped ("descartar"): the orchestrator is told and it leaves the pinned list.
    func close(_ ask: RemoteTeamAsk, done: Bool) {
        guard let team else { return }
        client.send(.teamAsk(teamId: team.id, id: ask.id, action: done ? "hecha" : "descartar"))
        if replyingTo == ask.id { replyingTo = nil }
    }

    /// The team's members by lowercased name, to colour the orders by who gets them.
    var teamRoles: [String: RemoteTeamRole] {
        Dictionary((team?.members ?? []).map { ($0.name.lowercased(), $0.role) }, uniquingKeysWith: { a, _ in a })
    }
    /// A report from before Relevo marked them: an executor's «ESTADO: …» or a researcher's «Conclusión: …».
    func reportGuess(_ item: RemoteItem) -> RemoteSender? {
        guard let ref = summary?.team, ref.role != .orchestrator,
              let lead = team?.members.first(where: { $0.role == .orchestrator }) else { return nil }
        let pattern = ref.role == .researcher ? #"^\s*[*_#>\- ]*conclusi[oó]n\b"# : #"^\s*\**ESTADO:?\**\s*(hecho|esperando|bloqueado)"#
        guard item.text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
        return RemoteSender(name: lead.name, role: .orchestrator, label: String(localized: "report"), threadId: lead.threadId)
    }
    var items: [RemoteItem] { (thread?.items ?? []) + sending }
    /// Your messages on their way: shown at once, until the host shows them back.
    var sending: [RemoteItem] {
        (client.outgoing[threadId] ?? []).map {
            RemoteItem(id: Self.sendingPrefix + $0.id.uuidString, kind: .user, text: $0.text, title: nil, output: nil, toolName: nil,
                       toolState: nil, accountId: nil, model: nil, date: $0.date, options: nil, resolution: nil)
        }
    }
    static let sendingPrefix = "sending:"
    func isSending(_ id: String) -> Bool { id.hasPrefix(Self.sendingPrefix) }
    /// One of yours still waiting for a connection (not sent yet).
    func isWaiting(_ id: String) -> Bool {
        guard isSending(id), let uuid = UUID(uuidString: String(id.dropFirst(Self.sendingPrefix.count))) else { return false }
        return client.outgoingMessage(uuid, in: threadId)?.sentAt == nil
    }
    /// A message of yours being rewritten before it goes: one in the host's queue, or one waiting for the connection.
    struct Editing: Identifiable {
        enum Target { case queued(UUID), waiting(UUID) }
        let id = UUID()
        let target: Target
        let text: String
    }
    var editing: Editing?

    func canEdit(_ message: RemoteQueuedMessage) -> Bool { client.editsQueue && message.agent != true }
    func edit(_ message: RemoteQueuedMessage) { editing = Editing(target: .queued(message.id), text: message.text) }
    func editWaiting(_ id: String) {
        guard let uuid = UUID(uuidString: String(id.dropFirst(Self.sendingPrefix.count))),
              let message = client.outgoingMessage(uuid, in: threadId) else { return }
        editing = Editing(target: .waiting(uuid), text: message.text)
    }

    func save(_ editing: Editing, text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text != editing.text else { return }
        switch editing.target {
        case .queued(let id):
            client.send(.editQueued(threadId: threadId, messageId: id, text: text))
        case .waiting(let id):
            if !client.editOutgoing(id, in: threadId, text: text) {
                client.toast = String(localized: "It has already been sent: if it's still in the queue, edit it there")
            }
        }
    }

    func discardWaiting(_ id: String) {
        guard let uuid = UUID(uuidString: String(id.dropFirst(Self.sendingPrefix.count))) else { return }
        client.discardOutgoing(uuid, in: threadId)
    }
    var runtime: RemoteRuntime? { thread?.runtime }
    var isLoading: Bool { thread == nil }
    var isRunning: Bool { runtime?.isRunning ?? false }
    var hiddenCount: Int { max(0, (thread?.totalItems ?? 0) - (thread?.items.count ?? 0)) }
    /// Earlier messages the host still has (it keeps the newest 1,500) and can send on request.
    var canLoadEarlier: Bool { client.takesItemLimit && hiddenCount > 0 && (thread?.items.count ?? 0) < 1500 }
    func loadEarlier() { client.loadEarlier(threadId) }
    var isConnected: Bool { client.isConnected }

    /// The ones to choose from: not the hidden ones, unless this thread is on it.
    var accounts: [RemoteAccount] {
        (client.snapshot?.accounts ?? []).filter { $0.hidden != true || $0.id == runtime?.selectedAccountId }
    }
    var selectedAccount: RemoteAccount? { client.account(runtime?.selectedAccountId) }
    var selectedModel: RemoteModel? { selectedAccount?.model(runtime?.selectedModel) }

    var efforts: [String] { selectedModel?.efforts ?? [] }
    var effortTitle: String {
        if let e = runtime?.selectedEffort { return EffortLabel.name(e) }
        if let d = selectedModel?.defaultEffort { return EffortLabel.name(d) }
        return "Auto"
    }

    var subtitle: String {
        guard let account = selectedAccount else { return "" }
        return "\(account.name) · \(account.shortModelName(runtime?.selectedModel))"
    }

    /// While the agent works, sending queues the message on the Mac for when the turn ends —
    /// only if that Mac version has a queue (older ones would drop the message).
    var canSend: Bool {
        // Without a connection it still goes: it waits on this iPhone until the host is back.
        guard client.pairing != nil, !uploading else { return false }
        guard !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || attachments.contains(where: { $0.path != nil }) else { return false }
        return !isRunning || macSupportsQueue
    }

    var macSupportsQueue: Bool { runtime?.queued != nil }

    var queued: [RemoteQueuedMessage] { runtime?.queued ?? [] }
    var queuePaused: Bool { runtime?.queuePaused ?? false }

    /// Quota windows of the selected model (the Mac already applies per-family limits).
    var usage: [RemoteWindow] { runtime?.usage ?? selectedAccount?.status?.windows ?? [] }
    var usageNote: String? { runtime?.usageNote ?? (usage.isEmpty ? selectedAccount?.status?.note : nil) }
    /// The window that will run out first.
    var tightestWindow: RemoteWindow? { usage.max { $0.percent < $1.percent } }

    var pendingApprovals: Int { items.filter { $0.kind == .approval && $0.resolution == nil }.count }

    /// Transcript as displayed: with tools hidden, each run of tool calls becomes one expandable group.
    var rows: [Row] {
        // A reply that has started but has no text yet would only be an empty gap at the bottom.
        let items = self.items.filter { !($0.kind == .assistant && $0.usage == nil && $0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) }
        guard !showTools else { return items.map(Row.item) }
        var rows: [Row] = []
        var run: [RemoteItem] = []
        func flush() {
            defer { run = [] }
            guard !run.isEmpty else { return }
            let group = ActivityGroup(items: run)
            // Reasoning on its own is already a single collapsed line: no need to group it.
            guard !group.tools.isEmpty else { rows += run.map(Row.item); return }
            rows.append(.group(group))
            if expanded.contains(group.id) { rows += run.map(Row.item) }
        }
        for item in items {
            if item.kind == .tool || item.kind == .reasoning {
                run.append(item)
            } else {
                flush()
                rows.append(.item(item))
            }
        }
        flush()
        return rows
    }

    func toggle(_ group: ActivityGroup) {
        if expanded.remove(group.id) == nil { expanded.insert(group.id) }
    }

    /// First assistant item of each turn shows who answered (like the Mac).
    var authorHeaders: Set<String> {
        var result = Set<String>()
        var needsHeader = true
        for item in items {
            switch item.kind {
            case .user, .notice: needsHeader = true
            case .assistant:
                if needsHeader { result.insert(item.id); needsHeader = false }
            default: break
            }
        }
        return result
    }

    func account(_ id: UUID?) -> RemoteAccount? { client.account(id) }

    // MARK: - Files and images the agent mentions

    /// Image being shown in Quick Look (a temporary copy of the one on the Mac).
    var previewURL: URL?
    /// A non-image path the user tapped: offered to open on the Mac.
    var pathToOpenOnMac: String?
    private(set) var loadingPreview = false

    func thumbnail(_ path: String) async -> CGImage? {
        guard let data = await client.fetchImage(threadId: threadId, path: path, maxPixel: 480) else { return nil }
        return ThumbnailMaker.image(data: data, maxPixel: 480)
    }

    /// Images open here (fetched from the Mac); other paths can be shown on the Mac.
    func open(path: String) {
        guard FileReference.isImage(path) else {
            pathToOpenOnMac = path
            return
        }
        loadingPreview = true
        Task {
            defer { loadingPreview = false }
            guard let data = await client.fetchImage(threadId: threadId, path: path, maxPixel: 2400) else { return }
            let name = (path as NSString).deletingPathExtension.split(separator: "/").last.map(String.init) ?? "imagen"
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(name).jpg")
            try? data.write(to: url, options: .atomic)
            previewURL = url
        }
    }

    func openOnMac(_ path: String) {
        client.send(.openOnMac(threadId: threadId, path: path))
        client.toast = String(localized: "Opened on the Mac")
    }

    // MARK: - Lifecycle

    func onAppear() { client.subscribe(threadId) }
    func onDisappear() { client.unsubscribe(threadId) }

    // MARK: - Actions

    /// Messages sent from this screen: the transcript goes back to the last line on each one.
    private(set) var sentCount = 0

    func send() {
        let text = outgoingText
        guard canSend, !text.isEmpty else { return }
        draftTask?.cancel()
        sentCount += 1
        client.sendMessage(threadId: threadId, text: text, ask: replyingAsk?.id)
        replyingTo = nil
        draft = ""
        attachments = []
        draftTask?.cancel()   // the Mac clears its draft when it sends
    }

    /// The draft plus a line naming each attached image's path on the host (as on the computer).
    private var outgoingText: String {
        let files = attachments.compactMap { $0.path.map { "[Imagen adjunta: \($0)]" } }
        return ([draft.trimmingCharacters(in: .whitespacesAndNewlines)] + files).filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    // MARK: - Attached images

    /// An image from Photos, sent to the host as it's picked; the message names its path there.
    struct Attachment: Identifiable {
        let id = UUID()
        let thumbnail: CGImage?
        var path: String?
        var failed = false
    }

    var attachments: [Attachment] = []
    var canAttach: Bool { client.acceptsImages }
    var uploading: Bool { attachments.contains { $0.path == nil && !$0.failed } }

    /// Downscaled to 2048 px and JPEG (a photo's original can be several MB), then uploaded.
    func attach(_ data: Data) {
        guard let image = ThumbnailMaker.image(data: data, maxPixel: 2048), let jpeg = Self.jpeg(image) else {
            client.toast = String(localized: "Couldn't read the image")
            return
        }
        let entry = Attachment(thumbnail: ThumbnailMaker.image(data: jpeg, maxPixel: 160))
        attachments.append(entry)
        let name = "iphone-\(Int(Date().timeIntervalSince1970)).jpg"
        Task { [weak self, client, threadId] in
            let result = await client.uploadImage(threadId: threadId, name: name, data: jpeg)
            guard let self, let i = self.attachments.firstIndex(where: { $0.id == entry.id }) else { return }
            switch result {
            case .success(let path): self.attachments[i].path = path
            case .failure(let error):
                self.attachments[i].failed = true
                client.toast = error.message
            }
        }
    }

    func removeAttachment(_ id: UUID) { attachments.removeAll { $0.id == id } }

    private static func jpeg(_ image: CGImage) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }

    func stop() { client.send(.stop(threadId: threadId)) }

    func dequeue(_ message: RemoteQueuedMessage) { client.send(.dequeue(threadId: threadId, messageId: message.id)) }
    func sendQueuedNow(_ message: RemoteQueuedMessage) { client.send(.sendQueuedNow(threadId: threadId, messageId: message.id)) }

    /// Interrupts the agent and sends the draft right away (redirecting it), in the same conversation.
    func sendNow() {
        let text = outgoingText
        guard canSend, !text.isEmpty else { return }
        draftTask?.cancel()
        sentCount += 1
        client.sendMessage(threadId: threadId, text: text, now: true, ask: replyingAsk?.id)
        replyingTo = nil
        draft = ""
        attachments = []
        draftTask?.cancel()
    }
    func resumeQueue() { client.send(.resumeQueue(threadId: threadId)) }

    func answer(_ item: RemoteItem, answers: [String: String]) {
        client.send(.answer(threadId: threadId, itemId: item.id, answers: answers))
    }

    func approve(_ item: RemoteItem, option: RemoteOption) {
        client.send(.approve(threadId: threadId, itemId: item.id, optionId: option.id))
    }

    func select(_ account: RemoteAccount, model: RemoteModel) {
        client.send(.select(threadId: threadId, accountId: account.id, model: model.id))
    }

    func setEffort(_ effort: String?) { client.send(.setEffort(threadId: threadId, effort: effort)) }

    func setMode(_ mode: RemoteMode) { client.send(.setMode(threadId: threadId, mode: mode)) }

    func relay(to candidate: RemoteCandidate) {
        client.send(.relay(threadId: threadId, accountId: candidate.accountId, model: candidate.model))
    }

    /// The host can start a fresh session for this agent when you ask.
    var canRenewNow: Bool { client.renewsOnRequest }

    /// A fresh session now (the agent writes its handoff note first), or take back one that was still waiting.
    func renewNow(_ on: Bool = true) { client.send(.renewNow(threadId: threadId, on: on)) }
    var canStartClean: Bool { client.startsCleanSessions }
    /// A clean session: no handoff note, summary or trace (`on: false` takes back one still waiting).
    func startClean(_ on: Bool = true) { client.send(.renewNow(threadId: threadId, on: on, clean: on ? true : nil)) }

    /// nil = the Mac's default.
    func setLimitPlan(_ plan: RemoteLimitPlan?) { client.send(.setLimitPlan(threadId: threadId, plan: plan)) }

    func limitAction(_ action: LimitAction) { client.send(.limitAction(threadId: threadId, action: action)) }

    func suggestion(_ action: SuggestionAction) { client.send(.suggestion(threadId: threadId, action: action)) }
    /// The host lets the iPhone turn «Relevo suggests» off (it says how it is set).
    var canTurnOffSuggestions: Bool { client.suggestMode != nil }
    func turnOffSuggestions() {
        client.setSuggestMode("off")
        client.toast = String(localized: "Model suggestions are off. Settings › Relevo suggests turns them back on.")
    }

    func toggle(_ item: RemoteItem) { toggle(id: item.id) }

    func toggle(id: String) {
        if expanded.remove(id) == nil { expanded.insert(id) }
    }

    /// The Mac classifies what you're typing («Relevo suggests»), so the draft goes over after a short pause.
    private func scheduleDraftSync() {
        draftTask?.cancel()
        let text = draft
        draftTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(700))
            guard let self, !Task.isCancelled, self.isConnected else { return }
            self.client.send(.setDraft(threadId: self.threadId, text: text))
        }
    }
}
