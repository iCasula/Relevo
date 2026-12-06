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
