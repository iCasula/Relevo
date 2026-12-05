import SwiftUI
import AppKit

struct SidebarView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let selection = Binding<UUID?>(
            get: { store.selectedThreadId },
            set: { store.select($0) }
        )
        VStack(spacing: 0) {
            List(selection: selection) {
                Section {
                    SidebarActionRow(title: String(localized: "New thread"), symbol: "square.and.pencil", shortcut: "⌘N") {
                        store.newThread()
                    }
                    SidebarActionRow(title: String(localized: "Add project"), symbol: "folder.badge.plus", shortcut: "⌘O") {
                        store.showNewProject = true
                    }
                }
                Section("Projects") {
                    // A project without threads isn't listed: ⌘N starts one in the current project, and adding a
                    // project (again) starts its first thread.
                    ForEach(store.projects.filter { !store.threads(in: $0.id).isEmpty }) { project in
                        ProjectGroup(project: project)
                    }
                    if store.projects.isEmpty {
                        Text("No projects yet")
                            .foregroundStyle(.tertiary)
                            .font(.callout)
                    }
                }
            }
            .listStyle(.sidebar)
            UsageFooter()
        }
    }
}

struct SidebarActionRow: View {
    let title: String
    let symbol: String
    var shortcut: String? = nil
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack {
                Label(title, systemImage: symbol)
                Spacer()
                if let shortcut, hover {
                    Text(shortcut).font(.caption).foregroundStyle(.tertiary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}

struct ProjectGroup: View {
    @Environment(AppStore.self) private var store
    let project: Project
    @State private var hover = false
    @State private var confirmRemove = false

    var body: some View {
        let expanded = Binding<Bool>(
            get: { store.expandedProjects.contains(project.id) },
            set: { open in
                if open { store.expandedProjects.insert(project.id) } else { store.expandedProjects.remove(project.id) }
                store.saveState()
            }
        )
        DisclosureGroup(isExpanded: expanded) {
            let threads = store.threads(in: project.id)
            ForEach(threads) { thread in
                ThreadRow(thread: thread)
                    .tag(thread.id)
            }
            if threads.isEmpty {
                Button {
                    store.newThread(in: project)
                } label: {
                    Text("Start a thread").foregroundStyle(.tertiary)
                }
                .buttonStyle(.plain)
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "folder")
                    .foregroundStyle(.secondary)
                Text(project.name)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button {
                    store.newThread(in: project)
                } label: {
                    Image(systemName: "square.and.pencil")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
                .opacity(hover ? 1 : 0)
                .help("New thread in \(project.name)")
            }
            .onHover { hover = $0 }
            .help(abbreviateHome(project.path))
            .contextMenu {
                Button("New thread") { store.newThread(in: project) }
                Button("New thread in a worktree") { store.newWorktreeThread(in: project) }
                Button("Show in Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: project.path)])
                }
                Button("Open in Terminal") { ProjectActions.openTerminal(project.path) }
                Divider()
                Button("Set up shared memory (AGENTS.md)") { store.setupSharedMemory(project) }
                Divider()
                Button("Remove from Relevo…", role: .destructive) { confirmRemove = true }
            }
            .confirmationDialog("Remove “\(project.name)” from Relevo?", isPresented: $confirmRemove) {
                Button("Remove and delete its threads", role: .destructive) { store.removeProject(project) }
            } message: {
                Text("The project folder isn't touched; only the threads saved in Relevo are deleted.")
            }
        }
    }
}

struct ThreadRow: View {
    @Environment(AppStore.self) private var store
    let thread: ThreadModel
    @State private var renaming = false
    @State private var newTitle = ""

    var body: some View {
        row
            .contextMenu {
                Button("Rename…") { newTitle = thread.title; renaming = true }
                Button("Regenerate title with AI") { TopicNamer.regenerate(thread, store: store) }
                    .disabled(store.topicProvider() == nil || !thread.items.contains { $0.kind == .user })
                Divider()
                Button("Delete thread", role: .destructive) { store.deleteThread(thread) }
            }
            .alert("Rename thread", isPresented: $renaming) {
                TextField("Title", text: $newTitle)
                Button("Save") {
                    let t = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !t.isEmpty else { return }
                    thread.title = t
                    thread.titleSource = .manual
                    store.save(thread)
                }
                Button("Cancel", role: .cancel) {}
            }
    }

    private var row: some View {
        HStack(spacing: 8) {
            if let kind = thread.lastKind {
                Circle().fill(kind.tint).frame(width: 6, height: 6)
            } else {
                Circle().strokeBorder(.tertiary).frame(width: 6, height: 6)
            }
            if thread.comparisonId != nil {
                Image(systemName: "person.3.sequence").font(.caption2).foregroundStyle(.secondary)
                    .help("One of several agents doing the same task")
            } else if let w = thread.worktree {
                Image(systemName: "square.stack.3d.down.right").font(.caption2).foregroundStyle(.secondary)
                    .help("Own worktree · \(w.branch)")
            }
            Text(thread.title)
                .lineLimit(1)
                .help(thread.titleSource == .ai ? String(localized: "Topic set by AI · right-click to rename") : thread.title)
            if let pr = thread.pullRequest {
                Image(systemName: pr.state == "MERGED" ? "arrow.triangle.merge" : "arrow.triangle.pull")
                    .font(.caption2)
                    .foregroundStyle(pr.state == "MERGED" ? Color.purple : pr.state == "OPEN" ? Color.green : Color.secondary)
                    .help("PR #\(pr.number) \(GitMenu.stateName(pr.state))" + (pr.watching ? String(localized: " · watched") : ""))
            }
            Spacer(minLength: 4)
            if store.existingRuntime(thread.id)?.isRunning == true {
                ProgressView().controlSize(.mini)
            } else if store.existingRuntime(thread.id)?.limit != nil {
                Image(systemName: "hourglass").font(.caption2).foregroundStyle(.orange)
            } else if let tasks = store.existingRuntime(thread.id)?.backgroundTasks, !tasks.isEmpty {
                Image(systemName: "clock").font(.caption2).foregroundStyle(.secondary)
                    .help((tasks.count == 1 ? String(localized: "Waiting for a background task: ") : String(localized: "Waiting for \(tasks.count) background tasks: ")) + tasks.map(\.description).joined(separator: ", "))
            } else {
                Text(Formatters.relative(thread.updatedAt))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
    }
}

enum ProjectActions {
    static func openTerminal(_ path: String) {
        let url = URL(fileURLWithPath: path)
        let terminal = URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app")
        NSWorkspace.shared.open([url], withApplicationAt: terminal, configuration: NSWorkspace.OpenConfiguration())
    }
}

// MARK: - Usage footer

struct UsageFooter: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Limits")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    openWindow(id: "usage")
                } label: {
                    Image(systemName: "chart.bar.xaxis")
                }
                .buttonStyle(.borderless)
                .help("Token usage (⌥⌘U)")
                Button {
                    store.refreshAllUsage()
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .help("Refresh limits (⇧⌘R)")
                SettingsLink {
                    Image(systemName: "gearshape")
                }
                .buttonStyle(.borderless)
                .help("Subscriptions and settings")
            }
            ForEach(store.enabledAccounts) { account in
                AccountUsageRow(account: account)
            }
            if store.enabledAccounts.isEmpty {
                Text("Add a subscription in Settings")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
    }
}

struct AccountUsageRow: View {
    @Environment(AppStore.self) private var store
    let account: Account
    @State private var showDetail = false

    var body: some View {
        let s = store.status[account.id]
        Button {
            showDetail.toggle()
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    ProviderBadge(kind: account.kind, size: 14)
                    Text(account.name)
                        .font(.caption.weight(.medium))
                        .layoutPriority(1)
                    if let email = s?.email {
                        Text(email)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    Spacer(minLength: 2)
                    if let plan = s?.plan {
                        Text(plan)
                            .font(.system(size: 9, weight: .medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Theme.subtleFill, in: Capsule())
                            .layoutPriority(1)
                    }
                    if store.refreshing.contains(account.id) {
                        ProgressView().controlSize(.mini)
                    } else if s?.noPlan == true {
                        Image(systemName: "creditcard.trianglebadge.exclamationmark").font(.caption2).foregroundStyle(.orange)
                    } else if s?.isExhausted == true {
                        Image(systemName: "hourglass").font(.caption2).foregroundStyle(.red)
                    } else if s?.loggedIn == false {
                        Image(systemName: "person.crop.circle.badge.exclamationmark").font(.caption2).foregroundStyle(.orange)
                    }
                }
                if let windows = s?.windows, !windows.isEmpty {
                    ForEach(windows.prefix(2)) { w in
                        UsageBar(window: w, compact: true)
                    }
                } else if s?.loggedIn == false {
                    Text("Not signed in · click to sign in")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                } else if s?.noPlan == true {
                    Text(s?.error ?? String(localized: "The plan doesn't include this service"))
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .lineLimit(1)
                } else if let err = s?.error {
                    Text(err).font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                } else if let note = s?.note {
                    Text(note).font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .popover(isPresented: $showDetail, arrowEdge: .trailing) {
            AccountDetailPopover(account: account)
                .environment(store)
        }
    }
}

struct UsageBar: View {
    let window: UsageWindow
    var compact = false

    var body: some View {
        HStack(spacing: 6) {
            Text(window.label)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .frame(width: compact ? 62 : 120, alignment: .leading)
                .lineLimit(1)
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.primary.opacity(0.08))
                    Capsule()
                        .fill(Theme.usageColor(window.percent))
                        .frame(width: max(3, geo.size.width * min(1, window.percent / 100)))
                }
            }
            .frame(height: compact ? 4 : 6)
            Text("\(Int(window.percent.rounded()))%")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(window.percent >= 90 ? .red : .secondary)
                .frame(width: 32, alignment: .trailing)
        }
        .help(helpText)
    }

    private var helpText: String {
        var parts = ["\(window.label): " + String(localized: "\(Int(window.percent.rounded()))% used")]
        if let r = Formatters.reset(window.resetsAt) { parts.append(String(localized: "resets \(r)")) }
        if let d = window.detail { parts.append(d) }
        return parts.joined(separator: " · ")
    }
}

struct AccountDetailPopover: View {
    @Environment(AppStore.self) private var store
    let account: Account

    var body: some View {
        let s = store.status[account.id]
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                ProviderBadge(kind: account.kind, size: 22)
                VStack(alignment: .leading, spacing: 1) {
                    Text(account.name).font(.headline)
                    Text([account.kind.agentName, s?.plan, s?.email].compactMap { $0 }.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }
            if let windows = s?.windows, !windows.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(windows) { w in
                        VStack(alignment: .leading, spacing: 3) {
                            UsageBar(window: w)
                            if let r = Formatters.reset(w.resetsAt) {
                                Text(String(localized: "Resets \(r)") + (w.detail.map { " · \($0)" } ?? ""))
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                                    .padding(.leading, 116)
                            }
                        }
                    }
                }
            } else {
                Text(s?.error ?? String(localized: "No usage figures yet"))
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            if let note = s?.note {
                Label(note, systemImage: "info.circle").font(.caption).foregroundStyle(.secondary)
            }
            if let until = s?.exhaustedUntil, until > Date() {
                Label("Limit reached · available \(Formatters.reset(until) ?? "")", systemImage: "hourglass")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            Divider()
            HStack {
                if let at = s?.updatedAt {
                    Text("Updated \(Formatters.relative(at))").font(.caption2).foregroundStyle(.tertiary)
                }
                Spacer()
                Button("Sign in") { store.login(account) }
                Button {
                    store.refreshUsage(account.id)
                } label: {
                    Label("Refresh", systemImage: "arrow.clockwise")
                }
                .disabled(store.refreshing.contains(account.id))
            }
            .controlSize(.small)
        }
        .padding(16)
        .frame(width: 340)
    }
}
