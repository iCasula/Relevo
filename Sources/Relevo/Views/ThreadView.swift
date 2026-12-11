import SwiftUI
import QuickLook
import RelevoMarkdown
import AppKit

struct ThreadView: View {
    @Environment(AppStore.self) private var store
    @Bindable var thread: ThreadModel
    let runtime: ThreadRuntime
    @State private var showTrace = false
    @State private var showCompare = false
    @State private var showComparison = false
    /// Show every tool call, or fold each run of them into one summary row.
    @AppStorage("showTools") private var showTools = true

    var body: some View {
        let project = store.project(thread.projectId)
        VStack(spacing: 0) {
            if thread.items.isEmpty {
                EmptyThreadHero(project: project)
            } else {
                TranscriptView(thread: thread, runtime: runtime, showTools: showTools)
            }
            VStack(spacing: 10) {
                if let limit = runtime.limit {
                    LimitBanner(limit: limit, runtime: runtime)
                } else if let suggestion = runtime.suggester.suggestion {
                    SuggestionBar(suggestion: suggestion, suggester: runtime.suggester)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                if !runtime.queue.isEmpty {
                    QueueBar(runtime: runtime)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                ComposerView(thread: thread, runtime: runtime)
            }
            .frame(maxWidth: Theme.contentWidth)
            .padding(.horizontal, 24)
            .padding(.bottom, 18)
            .padding(.top, 6)
            .animation(.easeOut(duration: 0.18), value: runtime.suggester.suggestion)
            .animation(.easeOut(duration: 0.18), value: runtime.queue)
        }
        .quickLookPreview(Binding(get: { runtime.previewURL }, set: { runtime.previewURL = $0 }))
        .sheet(isPresented: $showTrace) {
            if let project {
                WorkStateSheet(thread: thread, project: project)
                    .environment(store)
            }
        }
        .sheet(isPresented: $showCompare) {
            CompareLaunchSheet(source: thread.items.isEmpty ? nil : thread, projectId: thread.projectId, prompt: thread.draft)
                .environment(store)
        }
        .sheet(isPresented: $showComparison) {
            if let c = store.comparisons.first(where: { $0.id == thread.comparisonId }) {
                ComparisonSheet(comparison: c).environment(store)
            }
        }
        .onChange(of: store.debugRequest) {
            if store.debugRequest == "trace" {
                showTrace = true
                store.debugRequest = nil
            }
        }
        .navigationTitle(thread.title)
        .navigationSubtitle(store.workPath(thread).map(abbreviateHome) ?? "")
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                // Each command the agent runs as its own row, or each run of them folded into one
                // "N actions" row (which opens on click). The change is often above what you're looking at.
                Button {
                    withAnimation(.easeOut(duration: 0.15)) { showTools.toggle() }
                    store.flash(showTools ? String(localized: "Showing each of the agent's actions") : String(localized: "Agent's actions grouped"))
                } label: {
                    Label(showTools ? "Group actions" : "Show each action",
                          systemImage: showTools ? "rectangle.compress.vertical" : "rectangle.expand.vertical")
                }
                .keyboardShortcut("t", modifiers: [.command, .option])
                .help(showTools ? "Group the agent's commands and tools into one line per batch (⌥⌘T)"
                      : "Show each of the agent's commands and tools separately (⌥⌘T)")
                Button {
                    showTrace = true
                } label: {
                    Label("Trace", systemImage: "list.bullet.clipboard")
                }
                .help("Work state: plan, where the agent was, files touched and git (what another agent would receive)")
                .disabled(thread.items.isEmpty)
                ThreadUsageButton(thread: thread, runtime: runtime)
                    .disabled(thread.items.isEmpty)
                GitMenu(thread: thread, runtime: runtime)
                QuickActionsMenu(thread: thread)
                if thread.comparisonId != nil {
                    Button { showComparison = true } label: { Label("Comparison", systemImage: "person.3.sequence.fill") }
                        .help("See the agents doing this same task and keep the best one")
                } else {
                    Button { showCompare = true } label: { Label("Several agents", systemImage: "person.3.sequence") }
                        .help("The same task for several agents, each in its own worktree, so you can keep the best result")
                }
                RelayMenu(thread: thread, runtime: runtime)
                if let project {
                    Menu {
                        let folder = store.workPath(thread) ?? project.path
                        Button("Show in Finder") {
                            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: folder)])
                        }
                        Button("Open in Terminal") { ProjectActions.openTerminal(folder) }
                        Button("Open in VS Code") {
                            if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.microsoft.VSCode") {
                                NSWorkspace.shared.open([URL(fileURLWithPath: folder)], withApplicationAt: app, configuration: NSWorkspace.OpenConfiguration())
                            }
                        }
                        Divider()
                        Button("Set up shared memory (AGENTS.md)") { store.setupSharedMemory(project) }
                    } label: {
                        Label("Project", systemImage: "folder")
                    }
                    .help("Project actions")
                }
            }
        }
    }
}

/// Toolbar menu: hand the current conversation to another subscription right now.
struct RelayMenu: View {
    @Environment(AppStore.self) private var store
    let thread: ThreadModel
    let runtime: ThreadRuntime

    var body: some View {
        Menu {
            Section("Continue the last request with…") {
                ForEach(store.enabledAccounts) { account in
                    Menu {
                        ForEach(store.visibleModels(for: account)) { model in
                            Button(model.name) { runtime.relay(to: account, model: model.id) }
                        }
                    } label: {
                        Text(accountLabel(account))
                    }
                }
            }
        } label: {
            Label("Handoff", systemImage: "arrow.triangle.swap")
        }
        .help("Hands the conversation (with all its context) over to another subscription")
        .disabled(!thread.items.contains { $0.kind == .user })
    }

    private func accountLabel(_ account: Account) -> String {
        var label = account.name
        if let s = store.status[account.id], !s.windows.isEmpty {
            label += " — " + String(localized: "\(Int(s.maxPercent.rounded()))% used")
        }
        if store.status[account.id]?.isExhausted == true { label += " (" + String(localized: "exhausted") + ")" }
        if store.status[account.id]?.noPlan == true { label += " (" + String(localized: "no plan") + ")" }
        return label
    }
}

struct EmptyThreadHero: View {
    @Environment(AppStore.self) private var store
    let project: Project?

    var body: some View {
        VStack(spacing: 14) {
            Spacer()
            HStack(spacing: -5) {
                ForEach(store.enabledAccounts.map(\.kind).uniqued(), id: \.self) { ProviderBadge(kind: $0, size: 30) }
            }
            Text("What shall we do in \(project?.name ?? String(localized: "this project"))?")
                .font(.system(size: 26, weight: .semibold, design: .rounded))
            if let project {
                Text(abbreviateHome(project.path))
                    .font(.callout.monospaced())
                    .foregroundStyle(.secondary)
            }
            Text("Choose a subscription and model below. If you hit a limit, switch agents and Relevo hands them all the context.")
                .font(.callout)
                .foregroundStyle(.tertiary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 460)
            Spacer()
        }
        .frame(maxWidth: .infinity)
        .padding()
    }
}

extension Array where Element: Hashable {
    func uniqued() -> [Element] {
        var seen = Set<Element>()
        return filter { seen.insert($0).inserted }
    }
}

struct TranscriptView: View {
    @Environment(AppStore.self) private var store
    let thread: ThreadModel
    let runtime: ThreadRuntime
    var showTools = true
    @AppStorage("showTurnUsage") private var showTurnUsage = true
    /// The last line is in view (the scroll view keeps it there as output arrives; see `FollowsBottom`).
    @State private var atBottom = true
    /// Bumped to go to the last line: on sending, or from the arrow button.
    @State private var jump = 0

    private enum Row: Identifiable {
        case item(ChatItem)
        case group(id: String, items: [ChatItem])

        var id: String {
            switch self {
            case .item(let item): item.id
            case .group(let id, _): id
            }
        }
    }

    /// With tools hidden, each run of tool calls (and reasoning) becomes one expandable summary row.
    private var rows: [Row] {
        // A reply that has started but has no text yet would only be an empty gap at the bottom.
        let items = thread.items.filter { !($0.kind == .assistant && $0.usage == nil && $0.changes == nil && $0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) }
        guard !showTools else { return items.map(Row.item) }
        var rows: [Row] = []
        var run: [ChatItem] = []
        func flush() {
            defer { run = [] }
            guard !run.isEmpty else { return }
            guard run.contains(where: { $0.kind == .tool }) else { rows += run.map(Row.item); return }
            let id = "group:" + run[0].id
            rows.append(.group(id: id, items: run))
            if runtime.expandedItems.contains(id) { rows += run.map(Row.item) }
        }
        for item in items {
            if item.kind == .tool || item.kind == .reasoning { run.append(item) } else { flush(); rows.append(.item(item)) }
        }
        flush()
        return rows
    }

    var body: some View {
        let headers = authorHeaders()
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                ChatTopSpacer()
                ForEach(rows) { row in
                    switch row {
                    case .item(let item):
                        VStack(alignment: .leading, spacing: 6) {
                            ItemView(item: item, runtime: runtime, showsAuthor: headers.contains(item.id))
                            TurnFooter(item: item, runtime: runtime, showUsage: showTurnUsage)
                        }
                        .id(item.id)
                    case .group(let id, let items):
                        VStack(alignment: .leading, spacing: 6) {
                            ToolGroupRow(items: items, isExpanded: runtime.expandedItems.contains(id)) {
                                withAnimation(.easeOut(duration: 0.15)) { runtime.toggleExpanded(id) }
                            }
                            // A turn that ended on a tool: its usage and changes show under the folded group.
                            if !runtime.expandedItems.contains(id), let last = items.last(where: { $0.usage != nil || $0.changes != nil }) {
                                TurnFooter(item: last, runtime: runtime, showUsage: showTurnUsage)
                            }
                        }
                        .id(id)
                    }
                }
                if runtime.isRunning {
                    WorkingIndicator(text: runtime.statusLine)
                } else if !runtime.backgroundTasks.isEmpty {
                    WaitingIndicator(tasks: runtime.backgroundTasks)
                }
            }
            .frame(maxWidth: Theme.contentWidth, alignment: .leading)
            .padding(.horizontal, 28)
            .padding(.top, 22)
            .padding(.bottom, 8)
            .frame(maxWidth: .infinity)
        }
        .followsBottom(atBottom: $atBottom, jump: jump)
        // Paths and images in replies open in Quick Look (folders in Finder) instead of the browser.
        .environment(\.openURL, OpenURLAction { url in
            guard let path = FileReference.path(from: url) else { return .systemAction }
            runtime.openReference(path)
            return .handled
        })
        // Sending from the composer always brings you back to the last line.
        .onChange(of: runtime.composerSends) { jump += 1 }
        .overlay(alignment: .bottomTrailing) {
            ZStack {
                if !atBottom {
                    JumpToBottomButton { jump += 1 }
                        .padding(.trailing, 22)
                        .padding(.bottom, 12)
                }
            }
            .animation(.snappy(duration: 0.2), value: atBottom)
        }
    }

    /// First assistant item of each turn (or after an agent switch) shows who answered.
    private func authorHeaders() -> Set<String> {
        var result = Set<String>()
        var needs = true
        for item in thread.items {
            switch item.kind {
            case .user, .notice: needs = true
            case .assistant:
                if needs { result.insert(item.id); needs = false }
            default: break
            }
        }
        return result
    }
}

struct WorkingIndicator: View {
    let text: String?
    @State private var phase = false

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 4) {
                ForEach(0..<3) { i in
                    Circle()
                        .fill(Color.secondary)
                        .frame(width: 5, height: 5)
                        .opacity(phase ? 1 : 0.25)
                        .animation(.easeInOut(duration: 0.6).repeatForever().delay(Double(i) * 0.2), value: phase)
                }
            }
            Text(text ?? String(localized: "Working…"))
                .font(.callout)
                .foregroundStyle(.secondary)
        }
        .onAppear { phase = true }
        .padding(.vertical, 4)
    }
}

/// The agent isn't working, it's waiting for something it left running (tests, a build…), and will pick up
/// on its own when it finishes.
struct WaitingIndicator: View {
    let tasks: [BackgroundTask]

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "clock")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 3) {
                    Text(tasks.count == 1 ? "Waiting for a background task" : "Waiting for \(tasks.count) background tasks")
                        .font(.callout.weight(.medium))
                        .foregroundStyle(.secondary)
                    ForEach(tasks) { task in
                        Text("\(task.description) · \(Self.elapsed(since: task.startedAt, now: context.date))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Text("The agent isn't working: it will pick up again by itself when that finishes.")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.vertical, 4)
        }
    }

    static func elapsed(since start: Date, now: Date) -> String {
        let minutes = Int(now.timeIntervalSince(start) / 60)
        if minutes < 1 { return String(localized: "just now") }
        if minutes < 60 { return "\(minutes) min" }
        return "\(minutes / 60) h \(minutes % 60) min"
    }
}

/// Messages waiting for the current turn to finish.
struct QueueBar: View {
    let runtime: ThreadRuntime

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label(runtime.queuePaused ? "Queue paused" : "Queued · sent as each turn ends",
                      systemImage: runtime.queuePaused ? "pause.circle" : "text.append")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(runtime.queuePaused ? Color.orange : Color.secondary)
                Spacer()
                if runtime.queuePaused {
                    Button("Resume") { runtime.resumeQueue() }
                        .controlSize(.small)
                        .disabled(runtime.isRunning)
                        .help("Send the next message in the queue")
                }
            }
            ForEach(Array(runtime.queue.enumerated()), id: \.element.id) { index, message in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("\(index + 1)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.tertiary)
                    Text(message.text)
                        .font(.callout)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        runtime.sendQueuedNow(message.id)
                    } label: {
                        Image(systemName: "bolt.fill").foregroundStyle(.orange)
                    }
                    .buttonStyle(.borderless)
                    .help("Send now: interrupts the agent and sends it this message right away")
                    Button {
                        runtime.removeQueued(message.id)
                    } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.borderless)
                    .help("Remove from the queue")
                }
            }
            if runtime.queuePaused {
                Text("The last turn didn't end well (error, limit or stopped). Check and resume whenever you like.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Theme.subtleFill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Theme.hairline))
    }
}

/// "Relevo suggests": the subscription, model and reasoning level that fit the request being written.
struct SuggestionBar: View {
    @Environment(AppStore.self) private var store
    let suggestion: Suggestion
    let suggester: Suggester

    var body: some View {
        if let account = store.account(suggestion.accountId) {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "wand.and.stars")
                    .foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(suggester.autoApplied ? "Relevo chose" : "Suggested")
                            .foregroundStyle(.secondary)
                        ProviderBadge(kind: account.kind, size: 14)
                        Text(headline(account))
                            .fontWeight(.medium)
                    }
                    .font(.callout)
                    Text(suggestion.reasons.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                Spacer(minLength: 6)
                if suggester.autoApplied {
                    Button("Undo") { suggester.undo() }
                        .controlSize(.small)
                } else {
                    Button("Use") { suggester.accept() }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .keyboardShortcut("u", modifiers: [.command, .shift])
                        .help("Use this subscription, model and reasoning (⇧⌘U)")
                }
                Button("Turn off") { store.setSuggestMode(.off) }
                    .controlSize(.small)
                    .help("Stop suggesting a model as you type, in every thread. Settings › Relevo suggests turns it back on.")
                Button {
                    suggester.dismiss()
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.borderless)
                .help("Hide until the next message")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Color.accentColor.opacity(0.07), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.accentColor.opacity(0.22)))
            .help(suggestion.profile.byAI ? "Task classified by the helper model" : "Task classified without AI (local heuristic)")
        }
    }

    private func headline(_ account: Account) -> String {
        var parts = [account.name, store.modelName(account, suggestion.model)]
        if let e = suggestion.effort { parts.append(EffortLabel.name(e)) }
        return parts.joined(separator: " · ")
    }
}

/// In the limit banner: the relay about to happen (with a countdown to stop it) or the wait for the reset.
struct LimitPlanStatus: View {
    @Environment(AppStore.self) private var store
    let runtime: ThreadRuntime

    var body: some View {
        if let pending = runtime.pendingRelay, let target = store.account(pending.accountId) {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let seconds = max(0, Int(pending.at.timeIntervalSince(context.date).rounded(.up)))
                HStack(spacing: 8) {
                    Image(systemName: "arrow.triangle.2.circlepath").foregroundStyle(.secondary)
                    Text("Handing over to **\(target.name) · \(store.modelName(target, pending.model))** in \(seconds) s, with all the context")
                        .font(.callout)
                    Spacer()
                    Button("Now") { runtime.relayNow() }
                        .buttonStyle(.borderedProminent)
                    Button("Don't hand over") { runtime.cancelPendingRelay() }
                }
            }
        } else if let at = runtime.thread.resumeAt {
            HStack(spacing: 8) {
                Image(systemName: "clock").foregroundStyle(.secondary)
                Text("The same agent will pick up where it left off \(Formatters.reset(at) ?? String(localized: "when the quota resets"))")
                    .font(.callout)
                Spacer()
                Button("Resume now") { Task { await runtime.resumeAfterReset(force: true) } }
                Button("Don't wait") { runtime.cancelResume() }
            }
        }
    }
}

struct LimitBanner: View {
    @Environment(AppStore.self) private var store
    let limit: LimitNotice
    let runtime: ThreadRuntime

    var body: some View {
        let account = store.account(limit.accountId)
        let candidates = store.relayCandidates(excluding: [limit.accountId])
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "hourglass")
                    .foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 2) {
                    Text(limit.isNoPlan ? "Your plan with \(account?.name ?? String(localized: "this provider")) doesn't include this service right now"
                         : limit.isCapacity ? "\(account?.name ?? String(localized: "The provider")) isn't available right now" : "Limit reached on \(account?.name ?? String(localized: "this subscription"))")
                        .font(.callout.weight(.semibold))
                    if limit.isNoPlan {
                        Text("You're still signed in, but the subscription doesn't give access (has it expired?). Continue with another agent without losing the context:")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if limit.isCapacity {
                        Text("The model is overloaded. Choose another model below or continue with another agent without losing the context:")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if let reset = Formatters.reset(limit.resetsAt) {
                        Text("Resets \(reset). Continue now with another agent without losing the context:")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Text("Continue now with another agent without losing the context:")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Button {
                    runtime.cancelPendingRelay()
                    runtime.limit = nil
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.borderless)
            }
            LimitPlanStatus(runtime: runtime)
            if let progress = WorkState.whereLeftOff(thread: runtime.thread, store: store) {
                Label("Left off at: \(progress)", systemImage: "point.topleft.down.to.point.bottomright.curvepath")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            if candidates.isEmpty {
                Text("No other subscription has quota available right now.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(candidates, id: \.account.id) { candidate in
                            Button {
                                runtime.relay(to: candidate.account, model: candidate.model)
                            } label: {
                                HStack(spacing: 6) {
                                    ProviderBadge(kind: candidate.account.kind, size: 14)
                                    Text("\(candidate.account.name) · \(store.modelName(candidate.account, candidate.model))")
                                    if let s = store.status[candidate.account.id], !s.windows.isEmpty {
                                        Text("\(Int(s.maxPercent.rounded()))%")
                                            .foregroundStyle(.secondary)
                                            .font(.caption.monospacedDigit())
                                    }
                                }
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.orange.opacity(0.25)))
    }
}
