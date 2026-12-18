import Foundation

/// iPhone → Mac.
public enum ClientMessage: Codable, Sendable {
    /// `features`: what this client understands beyond version 1 ("snapshotPatch": see `SnapshotPatch`).
    case hello(device: String, version: Int, features: [String]? = nil)
    /// The thread the companion is looking at (nil = none). The Mac then streams its transcript.
    /// `limit`: how many of its newest items to send at first (Relevo hosts with «subscribeLimit»; others send theirs).
    case subscribe(threadId: UUID?, limit: Int? = nil)
    /// Sent while the agent works, it is queued on the Mac and goes out when the turn ends.
    /// `ask`: the number of the orchestrator's request to you (P7) this message answers (Relevo hosts that list
    /// "teamAsks"): the host says so in the message and takes the request down.
    /// `id`: this message's own id (hosts that list "sendAck" answer `reply` with it as `requestId`, and take a
    /// repeat of it only once, so a message whose connection died can be sent again).
    case send(threadId: UUID, text: String, ask: Int? = nil, id: UUID? = nil)
    case dequeue(threadId: UUID, messageId: UUID)
    /// Interrupt the agent and send this now, in the same conversation (to redirect it).
    case sendNow(threadId: UUID, text: String, ask: Int? = nil, id: UUID? = nil)
    case sendQueuedNow(threadId: UUID, messageId: UUID)
    /// Rewrites your message waiting in the queue; it keeps its place (Relevo hosts that list "editQueued").
    case editQueued(threadId: UUID, messageId: UUID, text: String)
    case resumeQueue(threadId: UUID)
    case stop(threadId: UUID)
    case approve(threadId: UUID, itemId: String, optionId: String)
    /// Answers to the agent's questions (question → chosen option(s) or free text).
    case answer(threadId: UUID, itemId: String, answers: [String: String])
    case select(threadId: UUID, accountId: UUID, model: String)
    case setEffort(threadId: UUID, effort: String?)
    case setMode(threadId: UUID, mode: RemoteMode)
    /// Lets the Mac classify the request being typed («Relevo suggests»).
    case setDraft(threadId: UUID, text: String)
    case suggestion(threadId: UUID, action: SuggestionAction)
    case relay(threadId: UUID, accountId: UUID, model: String)
    case newThread(projectId: UUID, requestId: UUID)
    case refreshUsage
    /// Live Activity push tokens of this iPhone, so the Mac can update it through APNs.
    case registerLiveActivity(LiveActivityRegistration)
    /// An image the thread mentions, downscaled to `maxPixel` (the Mac only serves files named in that thread).
    case fetchImage(requestId: UUID, threadId: UUID, path: String, maxPixel: Int)
    /// Show a path the thread mentions on the Mac (Quick Look for files, Finder for folders).
    case openOnMac(threadId: UUID, path: String)
    /// What the thread does when its agent runs out of quota (nil = the default in the Mac's settings).
    case setLimitPlan(threadId: UUID, plan: RemoteLimitPlan?)
    /// About the limit in progress: relay now, don't relay, carry on now, don't wait.
    case limitAction(threadId: UUID, action: LimitAction)
    /// A team of agents: pause, resume (Relevo hosts only; the Mac app has no teams).
    case teamAction(teamId: String, action: String)
    /// Add a decision to a team, or withdraw one by number (Relevo hosts only).
    case teamDecisions(teamId: String, add: String?, remove: String?)
    /// The team's memory: kind "milestone", "decision" or "finding"; add, remove or toggle (by number).
    case teamMemory(teamId: String, kind: String, add: String?, remove: String?, toggle: String?)
    /// A message held while the team was paused: action "send" or "discard" (id "*" for all).
    case teamHeld(teamId: String, id: String, action: String)
    /// A request the orchestrator pinned for you (Relevo hosts that list "teamAsks"): action "hecha" (done)
    /// or "descartar" (you won't do it); the orchestrator is told either way.
    case teamAsk(teamId: String, id: Int, action: String)
    /// A fresh session for this agent now, whatever the size of its context (Relevo hosts that list "renewNow"):
    /// it writes its handoff note first; mid-turn, when the turn ends. `on: false` takes back one still waiting.
    /// `clean: true` (hosts that list "cleanSession"): a clean session instead, with nothing handed over.
    case renewNow(threadId: UUID, on: Bool, clean: Bool? = nil)
    /// The host's own program (Relevo hosts that list "hostUpdate"): action "check" looks for a new version,
    /// "apply" installs it (the host restarts when its agents are idle), "restartNow" doesn't wait for them.
    case hostUpdate(action: String)
    /// One of the host's Notifications switches (Relevo hosts that list "notifyKinds"): whether that kind of news
    /// reaches you as a notification. Kinds: pedir, permiso, parado, hito, auditoria, corte.
    case setNotify(kind: String, on: Bool)
    /// An image for the agent, saved on the host (Relevo hosts that list "attachments"): `reply` gives its path there.
    case uploadImage(requestId: UUID, threadId: UUID, name: String, data: Data)
    /// Hides a thread in the apps' lists, or shows it again (Relevo hosts that list "hideItems"). It keeps working.
    case setThreadHidden(threadId: UUID, hidden: Bool)
    /// Hides a project, with its threads, in the apps' lists, or shows it again (Relevo hosts that list "hideItems").
    case setProjectHidden(projectId: UUID, hidden: Bool)
    /// Some of the host's settings (only what `settings` carries changes). The iPhone sends «Relevo suggests»
    /// (`suggestMode`) when the host told it the current one in `hostSettings`. `requestId`: the host answers `reply`.
    case setSettings(settings: RemoteSettingsChange, requestId: UUID? = nil)
    /// Changes a team without starting over (Relevo hosts): what `changes` leaves out stays as it is. The
    /// orchestrator is told what changed. `requestId`: the host answers `reply` (adding an executor in its own
    /// worktree can take minutes in a big repository).
    case updateTeam(teamId: String, changes: RemoteTeamChanges, requestId: UUID? = nil)
    /// A team's guardrail for deletions and writes outside the project, on or off (Relevo hosts that list "guard").
    case setGuard(teamId: String, on: Bool, requestId: UUID? = nil)
    /// Whether a team's orchestrator decides the others' permissions (Relevo hosts that list "leadApproves").
    case setLeadApproves(teamId: String, on: Bool, requestId: UUID? = nil)
    /// The order you dragged a project's threads into, from the top (Relevo hosts that list "threadOrder"). An empty
    /// list goes back to newest first. Threads left out (hidden ones) keep their place after these.
    case reorderThreads(projectId: UUID, threadIds: [UUID], requestId: UUID? = nil)
}

/// The settings a client changes with `setSettings`: what is nil isn't sent, and stays as it is.
public struct RemoteSettingsChange: Codable, Hashable, Sendable {
    /// «Relevo suggests» while you type: "off", "suggest" or "auto".
    public var suggestMode: String?

    public init(suggestMode: String? = nil) {
        self.suggestMode = suggestMode
    }
}

/// What `updateTeam` changes. Anything nil is left out of the message, and stays as it is on the host.
public struct RemoteTeamChanges: Codable, Hashable, Sendable {
    /// A member's new name, subscription and model (always both: the host reads a missing model as the default),
    /// reasoning effort ("" for the model's own) or instructions ("" for none). `paused` (Relevo hosts that list
    /// "teamMemberPause"): pauses it to save quota, or makes it available again; never the orchestrator.
    public struct Member: Codable, Hashable, Sendable {
        public var threadId: UUID
        public var name: String?
        public var accountId: UUID?
        public var model: String?
        public var effort: String?
        public var notes: String?
        public var paused: Bool?

        public init(threadId: UUID, name: String? = nil, accountId: UUID? = nil, model: String? = nil, effort: String? = nil, notes: String? = nil, paused: Bool? = nil) {
            self.threadId = threadId
            self.name = name
            self.accountId = accountId
            self.model = model
            self.effort = effort
            self.notes = notes
            self.paused = paused
        }
    }

    /// A new member: its subscription, model, effort and instructions.
    public struct NewMember: Codable, Hashable, Sendable {
        public var accountId: UUID
        public var model: String
        public var effort: String?
        public var notes: String?

        public init(accountId: UUID, model: String, effort: String? = nil, notes: String? = nil) {
            self.accountId = accountId
            self.model = model
            self.effort = effort
            self.notes = notes
        }
    }

    public struct Added: Codable, Hashable, Sendable {
        public var executors: [NewMember]?
        public var researcher: NewMember?

        public init(executors: [NewMember]? = nil, researcher: NewMember? = nil) {
            self.executors = executors
            self.researcher = researcher
        }
    }

    public var goal: String?
    public var members: [Member]?
    /// Threads that leave the team (they carry on as normal threads).
    public var remove: [UUID]?
    public var add: Added?
    /// The daily budget (usd 0: none).
    public var budget: RemoteTeamBudget?

    public init(goal: String? = nil, members: [Member]? = nil, remove: [UUID]? = nil, add: Added? = nil, budget: RemoteTeamBudget? = nil) {
        self.goal = goal
        self.members = members
        self.remove = remove
        self.add = add
        self.budget = budget
    }

    public var isEmpty: Bool {
        goal == nil && (members ?? []).isEmpty && (remove ?? []).isEmpty && (add?.executors ?? []).isEmpty && add?.researcher == nil && budget == nil
    }
}

public enum LimitAction: String, Codable, Sendable {
    case relayNow, cancelRelay, resumeNow, cancelResume
    /// Stay on this model: wait until it has quota (or balance) again and carry on there (Relevo hosts).
    case wait
}

public enum SuggestionAction: String, Codable, Sendable {
    /// Use the suggested subscription/model/effort.
    case accept
    /// Hide it until the next message.
    case dismiss
    /// Revert a suggestion that was applied automatically.
    case undo
}

/// Mac → iPhone.
public enum ServerMessage: Codable, Sendable {
    case welcome(name: String, version: Int)
    /// Where else the Mac can be reached (its IPv4 addresses and listening port), sent after `welcome`.
    case addresses(hosts: [String], port: UInt16)
    case snapshot(RemoteSnapshot)
    case thread(RemoteThread)
    case threadPatch(RemoteThreadPatch)
    case created(requestId: UUID, threadId: UUID)
    case toast(String)
    /// State for the Live Activity (sent whenever it changes).
    case activity(RelevoActivityState)
    /// Answer to `fetchImage`: JPEG data, or why it isn't available.
    case image(requestId: UUID, data: Data?, error: String?)
    /// The answer to a request (`uploadImage`): its path on the host, or why it failed.
    case reply(requestId: UUID, ok: Bool, path: String?, error: String?)
}

public enum CompanionCoding {
    public static let version = 1

    public static func encode<T: Encodable>(_ value: T) throws -> Data {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .secondsSince1970
        return try e.encode(value)
    }

    public static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .secondsSince1970
        return try d.decode(type, from: data)
    }
}
