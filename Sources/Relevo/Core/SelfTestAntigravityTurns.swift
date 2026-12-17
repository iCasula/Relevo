import Foundation

/// `Relevo --selftest agyturns`: one agy at a time per thread, and only the current one listened to. A real thread,
/// and the adapter on its own, against a stand-in `agy` that streams its reply slowly (no network, its own data folder).
extension SelfTest {
    /// What a run of the stand-in does depends on a word in its message. Every run uses the same step number, as two
    /// that resume the same conversation do.
    ///  - DENIED: an action its mode denies, and the turn ends there without a word.
    ///  - HANG: says something, then works until it's cut. Cut, it closes its turn (with a denied action) and goes on
    ///    streaming for a while.
    ///  - BREAK: says something, then exits with an error and no result.
    ///  - LINGER: replies, and takes a moment to exit after its result.
    ///  - anything else: streams a reply in small pieces.
    private static func standInAgy(log: String) -> String {
        #"""
        #!/bin/bash
        case " $* " in *" stream-json "*) ;; *) exit 0 ;; esac
        message=""; skip=false
        for a in "$@"; do case "$a" in -p=*) message="${a#-p=}" ;; --dangerously-skip-permissions) skip=true ;; esac; done
        case "$message" in *permiso*) who=RETRY ;; *) who="${message%% *}" ;; esac
        note() { echo "$1 $who $skip" >> \#(shellQuote(log)); }
        step() { printf '{"event":"step_update","step_update":{"conversation_id":"c1",%s}}\n' "$1"; }
        result() { printf '{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":""%s}}\n' "$1"; }
        stream() {
          local text="$1" i
          for ((i = 0; i < ${#text}; i += 12)); do
            step "\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"${text:i:12}\""
            sleep 0.02
          done
        }
        denied=',"denied_actions":[{"display_name":"write_file","path":"notes.txt"}]'
        cut() { trap '' INT; result "$denied"; stream "leftover of the cut turn, leftover of the cut turn. "; note end; exit 0; }
        trap 'note end; exit 0' TERM
        note start
        echo '{"event":"init","conversation_id":"c1"}'
        case "$who" in
          DENIED) result "$denied" ;;
          HANG) trap cut INT; stream "Working on it. "; while :; do sleep 0.02; done ;;
          BREAK) stream "Working on it. "; sleep 0.6; echo "something broke" >&2; note end; exit 1 ;;
          *) stream "Reply to $who: one two three four five six seven. one two three four five six seven."; result
             [ "$who" = LINGER ] && sleep 0.5 ;;
        esac
        note end
        """#
    }

    static func agyTurns() async {
        var failures = 0
        func check(_ ok: Bool, _ what: String, _ got: @autoclosure () -> Any = "") {
            print((ok ? "ok   " : "FAIL ") + what + (ok ? "" : " · got \(got())"))
            if !ok { failures += 1 }
        }
        func until(_ what: String, _ seconds: Double = 10, _ done: () -> Bool) async {
            let deadline = Date().addingTimeInterval(seconds)
            while !done() {
                if Date() > deadline { check(false, "never happened: \(what)"); return }
                try? await Task.sleep(for: .milliseconds(5))
            }
        }

        // Its own data folder, never the user's, and an isolated HOME with a login that looks good.
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("relevo-agyturns-\(UUID().uuidString.prefix(6))").path
        defer { try? FileManager.default.removeItem(atPath: root) }
        setenv("RELEVO_DATA_DIR", "\(root)/data", 1)
        guard AppStore.supportDirectory.path.hasPrefix(root) else { check(false, "a data folder of its own"); return }
        let home = "\(root)/home", project = "\(root)/project", log = "\(root)/runs.log", fake = "\(root)/agy"
        let tokenPath = AntigravityLogin.tokenPath(home: home)
        for dir in [(tokenPath as NSString).deletingLastPathComponent, project] {
            try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        }
        let expiry = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3600))
        FileManager.default.createFile(atPath: tokenPath, contents: Data(#"{"token":{"access_token":"a","refresh_token":"r","expiry":"\#(expiry)"}}"#.utf8))
        FileManager.default.createFile(atPath: fake, contents: Data(standInAgy(log: log).utf8), attributes: [.posixPermissions: 0o755])
        let account = Account(kind: .gemini, name: "agy test", configDir: home, binaryPath: fake)

        func runs(_ what: String) -> [String] {
            ((try? String(contentsOfFile: log, encoding: .utf8)) ?? "").split(separator: "\n").map(String.init).filter { $0.hasPrefix(what) }
                .map { String($0.dropFirst(what.count + 1)) }
        }
        /// The most runs alive at once, as the stand-in wrote them down.
        func atOnce() -> Int {
            var now = 0, most = 0
            for line in ((try? String(contentsOfFile: log, encoding: .utf8)) ?? "").split(separator: "\n") {
                now += line.hasPrefix("start") ? 1 : -1
                most = max(most, now)
            }
            return most
        }
        func reply(_ who: String) -> String { "Reply to \(who): one two three four five six seven. one two three four five six seven." }

        // A thread, as the app runs it.
        let store = AppStore.shared
        store.settings.autoTopics = false
        store.accounts = [account]
        let work = Project(name: "agyturns", path: project)
        store.projects = [work]
        func stand() -> (ThreadModel, ThreadRuntime) {
            try? FileManager.default.removeItem(atPath: log)
            let thread = ThreadModel(projectId: work.id, mode: .ask, accountId: account.id, model: "gemini-4-neon-medium")
            store.threads = [thread]
            return (thread, store.runtime(for: thread))
        }
        func said(_ t: ThreadModel) -> [String] { t.items.filter { $0.kind == .assistant }.map(\.text) }
        func card(_ t: ThreadModel) -> ChatItem? { t.items.last { $0.kind == .approval && $0.resolution == nil } }
        func allow(_ t: ThreadModel, _ rt: ThreadRuntime) {
            guard let item = card(t), let option = item.options?.first(where: \.isAllow) else { check(false, "a card to allow"); return }
            rt.resolveApproval(itemId: item.id, option: option)
        }
        func settled(_ rt: ThreadRuntime) -> Bool { !rt.isRunning && (rt.queue.isEmpty || rt.queuePaused) && runs("start").count == runs("end").count }
        /// Time enough for anything left to start on its own.
        func quiet() async { try? await Task.sleep(for: .milliseconds(900)) }

        print("== A step you allow with nothing running goes at once")
        do {
            let (t, rt) = stand()
            rt.send("DENIED write the notes")
            await until("the card") { card(t) != nil && settled(rt) }
            allow(t, rt)
            check(rt.isRunning, "the thread shows as working")
            await until("the reply") { settled(rt) && runs("start").count == 2 }
            check(said(t) == [reply("RETRY")], "its reply", said(t))
            check(runs("start") == ["DENIED false", "RETRY true"], "only the step you allowed runs without asking", runs("start"))
            rt.closeSession()
        }

        print("== A step you allow once another turn is running waits for that turn to end")
        do {
            let (t, rt) = stand()
            rt.send("DENIED write the notes")
            rt.send("REPORT from a member")
            await until("the next reply begins") { said(t).count == 1 }
            allow(t, rt)
            await until("both replies") { settled(rt) && runs("start").count == 3 }
            check(said(t) == [reply("REPORT"), reply("RETRY")], "each reply whole, in a message of its own", said(t))
            check(atOnce() == 1, "never two agy on one conversation", atOnce())
            rt.closeSession()
        }

        print("== The same while the next message is on its way to the agent")
        do {
            let (t, rt) = stand()
            rt.send("DENIED write the notes")
            await until("the card") { card(t) != nil && settled(rt) }
            rt.send("REPORT from a member")
            allow(t, rt)
            await until("both replies") { settled(rt) && runs("start").count == 3 }
            check(said(t) == [reply("REPORT"), reply("RETRY")], "each reply whole, in a message of its own", said(t))
            check(atOnce() == 1, "never two agy on one conversation", atOnce())
            rt.closeSession()
        }

        print("== A turn cut to send a message leaves nothing in the next one")
        do {
            let (t, rt) = stand()
            rt.send("HANG on something long")
            await until("it says something") { said(t) == ["Working on it. "] }
            rt.sendNow("URGENT message")
            await until("the reply") { settled(rt) && runs("start").count == 2 }
            await quiet()
            check(said(t) == ["Working on it. ", reply("URGENT")], "nothing the cut turn still said", said(t))
            check(card(t) == nil, "no offer to retry what it was denied")
            check(atOnce() == 1, "never two agy on one conversation", atOnce())
            rt.closeSession()
        }

        for (word, what) in [("HANG", "is cut"), ("BREAK", "fails")] {
            print("== A step you allowed is dropped if the turn it waits for \(what)")
            let (t, rt) = stand()
            rt.send("DENIED write the notes")
            await until("the card") { card(t) != nil && settled(rt) }
            rt.send("\(word) on something long")
            await until("it says something") { said(t) == ["Working on it. "] }
            allow(t, rt)
            if word == "HANG" { rt.stop() }
            await until("the turn ends") { settled(rt) && runs("start").count >= 2 }
            await quiet()
            check(runs("start").map { $0.split(separator: " ")[0] } == ["DENIED", word[...]], "it doesn't run", runs("start"))
            let errors = t.items.filter { $0.kind == .error }.map(\.text)
            check(errors == (word == "HANG" ? [] : ["something broke"]), word == "HANG" ? "no error for the cut" : "the failure is shown", errors)
            rt.closeSession()
        }

        // The adapter on its own.
        var texts: [String: String] = [:], errors: [String] = [], events = 0, ended = 0, offer: ApprovalRequest?
        func session() throws -> AntigravityAgent {
            (texts, errors, events, ended, offer) = ([:], [], 0, 0, nil)
            try? FileManager.default.removeItem(atPath: log)
            let s = AntigravityAgent(account: account, cwd: project, model: "gemini-4-neon-medium", mode: .ask, resumeId: nil)
            s.onEvent = { event in
                events += 1
                switch event {
                case .textDelta(let key, let text): texts[key, default: ""] += text
                case .failure(let failure): errors.append(failure.message)
                case .approval(let request): offer = request
                case .turnFinished: ended += 1
                default: break
                }
            }
            try s.start()
            return s
        }
        do {
            print("== Once closed, nothing more is said")
            var s = try session()
            s.send("DENIED write the notes")
            await until("the offer") { offer != nil }
            s.send("REPORT from a member")
            await until("it says something") { !texts.isEmpty }
            s.close()
            let before = events
            offer?.respond("retry")
            s.send("LATE message")
            s.interrupt()
            await quiet()
            check(events == before, "no event", events - before)
            check(runs("start").count == 2, "and no agy starts", runs("start"))

            print("== A failure in the turn after a cut one is still a failure")
            s = try session()
            s.send("HANG on something long")
            await until("it says something") { texts.values.contains("Working on it. ") }
            s.interrupt()
            await until("the cut turn ends") { ended == 1 }
            s.send("BREAK")
            await until("the next one ends") { ended == 2 }
            check(errors == ["something broke"], "it's reported", errors)
            check(texts.values.sorted() == ["Working on it. ", "Working on it. "], "and the cut one added nothing", texts)
            s.close()

            print("== An agy that is slow to exit doesn't end the next turn")
            s = try session()
            s.send("LINGER a little")
            await until("its turn ends") { ended == 1 }
            try? await Task.sleep(for: .milliseconds(450))
            s.send("REPORT from a member")
            await until("the next one ends") { ended == 2 }
            await quiet()
            check(texts.values.sorted() == [reply("LINGER"), reply("REPORT")], "both replies whole", texts)
            check(ended == 2 && errors.isEmpty && atOnce() == 1, "two turns, one agy at a time", (ended, errors, atOnce()))

            print("== A turn stopped before its agy starts never starts")
            s.send("LINGER a little")
            await until("its turn ends") { ended == 3 }
            s.send("NEVER")
            s.interrupt()
            check(ended == 4, "it ends at once", ended)
            await quiet()
            check(!runs("start").contains("NEVER false") && ended == 4, "and no agy starts for it", runs("start"))
            s.close()
        } catch { check(false, "the adapter starts", error) }

        print(failures == 0 ? "ALL OK" : "\(failures) FAILURES")
    }
}
