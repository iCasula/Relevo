import Foundation

/// Gemini through Google's Antigravity CLI (`agy -p … --output-format stream-json --conversation <id>`),
/// using the Antigravity Google login. One process per turn; the conversation id keeps the context.
///
/// One agy at a time, and only the current one is listened to. Two on the same conversation read the same history
/// from disk, so they answer the same thing with the same step numbers, and both replies would land in one message,
/// spliced piece by piece (the host does the same, Host/lib/antigravity.mjs).
@MainActor
final class AntigravityAgent: AgentSession {
    var onEvent: ((AgentEvent) -> Void)?

    private let account: Account
    private let cwd: String
    private var model: String
    private var mode: PermissionMode
    private var conversationId: String?
    /// The last agy started. It may still be leaving when the next turn begins, which waits for it.
    private var proc: LineProcess?
    /// The run whose lines count: none from the start of a turn until its agy is launched, nor once closed.
    private var run: Run?
    /// Denied steps you allowed while another turn was running: they go when that one ends well.
    private var granted: [String] = []
    private var closed = false
    private var turnActive = false
    private var streamedSteps = Set<Int>()
    private var anyText = false
    private var failureReported = false
    private let nonce = String(UUID().uuidString.prefix(4))
    private var turn = 0
    private var effort: String?
    /// This turn's model calls with their usage, and the conversation's running totals from the last result
    /// (for an agy that doesn't say a call's usage).
    private var turnCalls = 0
    private var lastTotals: (conversation: String?, usage: TokenUsage)?

    private final class Run {
        /// It gave its result, or exited.
        var done = false
        /// Relevo stopped it.
        var cut = false
    }

    static let compactKey = "AGY_CLI_AUTO_COMPACT_OVERRIDE"
    /// Where agy compacts a conversation, as the host does (AGY_COMPACT_AT in Host/lib/antigravity.mjs).
    static let compactAt = "200K"

    /// agy's counts: input_tokens leaves out what the model read from its prompt cache (cache_read_tokens),
    /// output_tokens takes in the thinking, and total_tokens is input + output, so it says nothing of the cache.
    private func agyUsage(_ u: JSONObject) -> TokenUsage {
        TokenUsage.normalized(model: model.isEmpty ? nil : model, input: u.int("input_tokens") ?? 0,
                              cacheRead: u.int("cache_read_tokens") ?? 0, output: u.int("output_tokens") ?? 0,
                              reasoning: u.int("thinking_tokens") ?? 0, total: nil, inputIncludesCache: false)
    }

    init(account: Account, cwd: String, model: String, mode: PermissionMode, resumeId: String?) {
        self.account = account
        self.cwd = cwd
        self.model = model
        self.mode = mode
        self.conversationId = resumeId
        self.resumedConversation = resumeId != nil
    }

    private let resumedConversation: Bool

    func start() throws {
        guard Binaries.launch(for: account) != nil else { throw AgentStartError.binaryNotFound(.gemini) }
    }

    /// Everything the adapter says goes through here: once closed, nothing does.
    private func emit(_ event: AgentEvent) {
        guard !closed else { return }
        onEvent?(event)
    }

    func send(_ text: String) {
        runTurn(text, skipPermissions: mode == .full)
    }

    /// Runs again a step agy was denied, now with permission: at once, or after the turn that is running.
    private func retry(_ text: String) {
        guard !closed else { return }
        if turnActive { granted.append(text); return }
        emit(.turnStarted(reason: nil))
        runTurn(text, skipPermissions: true)
    }

    private func finishTurn() {
        granted.removeAll()
        turnActive = false
        emit(.turnFinished)
    }

    private func runTurn(_ text: String, skipPermissions: Bool) {
        guard !closed else { return }
        guard let launch = Binaries.launch(for: account) else {
            emit(.failure(AgentFailure(kind: .other, message: AgentStartError.binaryNotFound(.gemini).localizedDescription)))
            finishTurn()
            return
        }
        let stillWorking = run.map { !$0.done } ?? false
        run = nil   // whatever the last one still says goes nowhere
        turn += 1
        turnActive = true
        failureReported = false
        streamedSteps.removeAll()
        anyText = false
        turnCalls = 0
        emit(.status(String(localized: "Gemini is working…")))
        let home = AntigravityRuns.home(of: launch)
        let account = account, turnNumber = turn
        startTask = Task { [weak self] in
            await self?.lastProcessLeft(grace: stillWorking ? 0 : 3)
            guard let self, !self.closed, self.turn == turnNumber, self.turnActive else { return }
            let start = await AntigravityRuns.beginTurn(account, home: home)
            guard !self.closed, self.turn == turnNumber, self.turnActive else {
                // Stopped before agy started: give back what the gate handed out.
                if case .go(let holdsGate) = start {
                    AntigravityRuns.endTurn(home: home)
                    if holdsGate { await AntigravityGate.shared.unlock(home) }
                }
                return
            }
            self.startTask = nil
            switch start {
            case .signedOut:
                self.report(AgentFailure(kind: .auth, message: String(localized: "The Antigravity session isn't valid, and Relevo doesn't open the browser on its own.")))
                self.finishTurn()
            case .go(let holdsGate):
                self.launchTurn(launch, text: text, skipPermissions: skipPermissions, home: home, holdsGate: holdsGate)
            }
        }
    }

    private var startTask: Task<Void, Never>?

    /// The last agy is gone. After its result it has a moment to save the conversation and exit; then it's stopped.
    private func lastProcessLeft(grace: TimeInterval) async {
        guard let last = proc else { return }
        func wait(_ seconds: TimeInterval) async {
            let deadline = Date().addingTimeInterval(seconds)
            while last.isRunning, Date() < deadline { try? await Task.sleep(for: .milliseconds(30)) }
        }
        await wait(grace)
        last.terminate()
        await wait(5)   // it's killed 3 s after being asked to stop
    }

    private func launchTurn(_ launch: Launch, text: String, skipPermissions: Bool, home: String, holdsGate: Bool) {
        var args = launch.prefixArgs + ["--output-format", "stream-json"]
        if !model.isEmpty { args += ["--model", model] }
        if let effort, !effort.isEmpty { args += ["--effort", effort] }
        switch mode {
        case .autoEdit: args += ["--mode", "accept-edits"]
        case .plan: args += ["--mode", "plan"]
        case .ask, .full: break
        }
        if skipPermissions { args.append("--dangerously-skip-permissions") }
        // agy runs a slash command a message starts with («/clear …» empties the conversation): what you write goes as text.
        args.append("--disable-slash-commands")
        if let conversationId { args += ["--conversation", conversationId] }
        args.append("-p=" + text)
        // On its own agy compacts a conversation only when the model's window is nearly full (a million tokens
        // with Gemini 4), and every model call rereads the whole context. A threshold set in the environment wins.
        var environment = launch.environment
        if environment[Self.compactKey]?.isEmpty ?? true { environment[Self.compactKey] = Self.compactAt }
        let p = LineProcess(executable: launch.executable, arguments: args, cwd: cwd, environment: environment)
        let run = Run()
        p.onLine = { [weak self] line in
            guard let self, self.run === run, !(run.cut && run.done) else { return }
            self.handle(line, run)
        }
        // Holds the process until it exits, closed or not: its end gives back the turn it counts as.
        p.onExit = { [weak self] code in
            p.onExit = nil
            AntigravityRuns.endTurn(home: home)
            guard let self, self.run === run else { return }
            self.exited(run, code, p.stderrTail)
        }
        do {
            try p.start()
            p.closeInput()
            proc = p
            self.run = run
            if holdsGate { AntigravityRuns.releaseAfterRefresh(home: home) { [weak p] in p?.isRunning ?? false } }
        } catch {
            p.onExit = nil
            AntigravityRuns.endTurn(home: home)
            if holdsGate { Task { await AntigravityGate.shared.unlock(home) } }
            emit(.failure(AgentFailure(kind: .other, message: error.localizedDescription)))
            finishTurn()
        }
    }

    func setModel(_ model: String) { self.model = model }
    func setMode(_ mode: PermissionMode) { self.mode = mode }
    func setEffort(_ effort: String?) { self.effort = effort }

    func interrupt() {
        guard turnActive else { return }
        granted.removeAll()
        if startTask != nil {
            // Still waiting for the gate or for the last agy to leave: the turn ends without agy ever starting.
            startTask = nil
            finishTurn()
        } else {
            run?.cut = true
            proc?.interruptSignal()
        }
    }

    func close() {
        closed = true
        startTask = nil
        run = nil
        granted.removeAll()
        turnActive = false
        proc?.terminate()
        proc = nil
    }

    private func key(_ step: Int) -> String { "\(nonce)-\(turn)-\(step)" }

    private func handle(_ line: String, _ run: Run) {
        guard let o = JSONUtil.parse(line), let event = o.str("event") else { return }
        switch event {
        case "init":
            if let id = o.str("conversation_id"), id != conversationId {
                conversationId = id
                emit(.sessionStarted(id))
            }
        case "step_update":
            guard let step = o.obj("step_update") else { return }
            handleStep(step)
        case "result":
            guard let r = o.obj("result") else { return }
            if let id = r.str("conversation_id"), id != conversationId {
                conversationId = id
                emit(.sessionStarted(id))
            }
            if !anyText, let response = r.str("response")?.trimmingCharacters(in: .whitespacesAndNewlines), !response.isEmpty {
                emit(.textFinal(key: key(999), text: response))
            }
            if r.str("status") == "ERROR" || r.has("error") {
                let message = r.str("error") ?? String(localized: "Antigravity returned an error.")
                let lower = message.lowercased()
                if turn == 1, resumedConversation, lower.contains("not found") || lower.contains("conversation") && lower.contains("invalid") {
                    report(AgentFailure(kind: .sessionLost, message: message))
                } else {
                    report(AgentFailure(kind: LimitDetector.classify(message), message: message))
                }
            }
            let denied = r.objs("denied_actions")
            if let u = r.obj("usage") {
                // The result says the conversation's running totals, not this turn's: with its model calls already
                // counted it only sets the baseline. An agy that didn't say them gets the difference with the last
                // result; a new conversation's totals are its first turn, and a resumed one's first result only
                // sets the baseline.
                let totals = agyUsage(u)
                if turnCalls == 0 {
                    var part: TokenUsage?
                    if let lastTotals, lastTotals.conversation == conversationId { part = totals - lastTotals.usage }
                    else if !resumedConversation || turn > 1 { part = totals }
                    if let part, !part.isEmpty { emit(.tokens([part])) }
                }
                lastTotals = (conversationId, totals)
            }
            run.done = true
            // A turn that was cut asks for nothing more.
            let offer = run.cut || denied.isEmpty ? nil : retryOffer(denied)
            if run.cut || failureReported { granted.removeAll() }
            if !granted.isEmpty {
                // The step you allowed goes on in this same turn: its end starts whatever waits in the queue, and
                // that would be a second agy on this conversation.
                if let offer { emit(.approval(offer)) }
                runTurn(granted.removeFirst(), skipPermissions: true)
                return
            }
            finishTurn()
            if let offer { emit(.approval(offer)) }
        default:
            break
        }
    }

    private func handleStep(_ s: JSONObject) {
        let index = s.int("step_index") ?? 0
        let state = s.str("state") ?? ""
        switch s.str("step_type") ?? "" {
        case "agent_response":
            if let delta = s.str("text_delta"), !delta.isEmpty {
                streamedSteps.insert(index)
                anyText = true
                emit(.textDelta(key: key(index), text: delta))
            } else if state == "DONE", !streamedSteps.contains(index), let text = s.str("text"), !text.isEmpty {
                anyText = true
                emit(.textFinal(key: key(index), text: text))
            }
            // A model call done: its usage is that call's, and what it read and wrote is the context the
            // conversation has now. Not a subagent's, which has a conversation of its own.
            let own = s.str("conversation_id").map { conversationId == nil || $0 == conversationId } ?? true
            if state == "DONE", own, let u = s.obj("usage") {
                let usage = agyUsage(u)
                if !usage.isEmpty {
                    turnCalls += 1
                    emit(.tokens([usage]))
                    emit(.context(used: usage.total, window: nil))
                }
            }
        case "tool":
            let info = s.obj("tool_info") ?? [:]
            let name = s.str("tool_name") ?? info.str("name") ?? String(localized: "tool")
            let params = info.obj("parameters")
            let k = key(index)
            if state == "ACTIVE" || state == "PENDING" || state == "RUNNING" {
                emit(.toolStarted(key: k, name: name, title: ToolSummary.title(name: name, input: params), input: params.map { JSONUtil.text($0) }))
            } else if state == "DONE" {
                emit(.toolStarted(key: k, name: name, title: ToolSummary.title(name: name, input: params), input: params.map { JSONUtil.text($0) }))
                let output = JSONUtil.flattenContent(info["output"] ?? info["result"] ?? s["output"])
                emit(.toolFinished(key: k, status: .done, output: ToolSummary.cap(output)))
            } else if state == "ERROR" || state == "CANCELED" {
                emit(.toolStarted(key: k, name: name, title: ToolSummary.title(name: name, input: params), input: params.map { JSONUtil.text($0) }))
                let message = info.obj("error")?.str("message") ?? "Error"
                emit(.toolFinished(key: k, status: .failed, output: message))
            }
        default:
            if let delta = s.str("text_delta"), !delta.isEmpty {
                emit(.reasoningDelta(key: key(index), text: delta))
            }
        }
    }

    /// Headless Antigravity auto-denies actions that need a permission. Offer to re-run with permission.
    private func retryOffer(_ denied: [JSONObject]) -> ApprovalRequest {
        let names = denied.map { $0.str("display_name") ?? $0.str("action") ?? String(localized: "action") }.uniqued().joined(separator: ", ")
        return ApprovalRequest(
            key: "retry-\(nonce)-\(turn)",
            title: String(localized: "Gemini needs permission for: \(names)"),
            detail: String(localized: "Antigravity can't ask in headless mode and denied the action. You can allow it and retry this step."),
            options: [
                ApprovalOption(id: "retry", label: String(localized: "Allow and retry"), isAllow: true),
                ApprovalOption(id: "deny", label: String(localized: "Ignore"), isAllow: false),
            ],
            resumesTurn: true
        ) { [weak self] choice in
            guard choice == "retry" else { return }
            self?.retry("Te concedo el permiso para la acción que se denegó (\(names)). Hazla ahora y continúa con la tarea.")
        }
    }

    private func report(_ failure: AgentFailure) {
        guard !failureReported else { return }
        failureReported = true
        emit(.failure(failure))
    }

    private func exited(_ run: Run, _ code: Int32, _ tail: String) {
        run.done = true
        if !run.cut && code != 0 && code != 2 && code != 15 && !failureReported {
            let message = tail.trimmingCharacters(in: .whitespacesAndNewlines).ifEmpty(String(localized: "Antigravity exited with code \(code)."))
            report(AgentFailure(kind: LimitDetector.classify(message), message: String(message.suffix(1200))))
        }
        if turnActive { finishTurn() }
    }
}

enum AntigravityUsage {
    /// Parses `agy -p /usage`: "<group>\t<label>\t<remaining>%\t<reset ISO>" per line.
    static func parse(_ text: String) -> [UsageWindow] {
        text.split(separator: "\n").compactMap { line in
            let cols = line.split(separator: "\t").map { $0.trimmingCharacters(in: .whitespaces) }
            guard cols.count >= 3, let remaining = Double(cols[2].replacingOccurrences(of: "%", with: "")) else { return nil }
            let group = cols[0].replacingOccurrences(of: " models", with: "").replacingOccurrences(of: " Models", with: "")
                .replacingOccurrences(of: " and ", with: "/")
            let kind = cols[1].lowercased()
            let period = kind.contains("week") ? "sem." : (kind.contains("5") || kind.contains("hour")) ? "5 h" : kind.contains("day") ? String(localized: "day") : ""
            let label = period == "sem." || period.isEmpty ? group : "\(group) \(period)"
            let detail = period == "sem." ? String(localized: "weekly limit") : cols[1]
            return UsageWindow(id: cols[0] + cols[1], label: label, percent: max(0, min(100, 100 - remaining)),
                               resetsAt: cols.count > 3 ? DateParse.any(cols[3]) : nil, detail: detail)
        }
    }

    static func parseModels(_ text: String) -> [ModelOption] {
        text.split(separator: "\n").compactMap { line in
            let cols = line.split(separator: "\t").map { $0.trimmingCharacters(in: .whitespaces) }
            guard cols.count >= 2, !cols[0].contains(" ") else { return nil }
            return ModelOption(id: cols[0], name: cols[1], efforts: EffortLevels.standard)
        }
    }
}
