import SwiftUI
import RelevoProtocol
import RelevoMarkdown

struct ThreadListView: View {
    @State private var viewModel: ThreadListViewModel
    @Environment(AppRouter.self) private var router
    /// «Reorder»: the threads show handles to drag them into your own order.
    @State private var editMode: EditMode = .inactive

    init(client: CompanionClient) {
        _viewModel = State(initialValue: ThreadListViewModel(client: client))
    }

    var body: some View {
        NavigationStack(path: $viewModel.path) {
            content
                .navigationTitle("Threads")
                .navigationSubtitle(hosts.count > 1 ? viewModel.client.pairing?.name ?? "" : "")
                .navigationDestination(for: UUID.self) { id in
                    ThreadDetailView(client: viewModel.client, threadId: id)
                }
                .toolbar { toolbar }
        }
        // Live Activity taps (and debug launch arguments) open a thread once the Mac's data is here.
        .onChange(of: router.threadToOpen, initial: true) { openPendingThread() }
        .onChange(of: viewModel.hasSnapshot) { openPendingThread() }
    }

    private var hosts: [PairingInfo] { viewModel.client.hosts }

    private func openPendingThread() {
        guard viewModel.hasSnapshot, let id = router.threadToOpen else { return }
        router.threadToOpen = nil
        viewModel.path = [id]
    }

    @ViewBuilder
    private var content: some View {
        if !viewModel.hasSnapshot {
            ContentUnavailableView {
                Label("Connecting to \(viewModel.client.pairing?.name ?? String(localized: "the Mac"))", systemImage: "macbook.and.iphone")
            } description: {
                ConnectionStatusRow(state: viewModel.client.state, macName: viewModel.client.pairing?.name ?? String(localized: "the Mac"),
                                    retry: viewModel.retry)
            }
        } else {
            List {
                if !viewModel.client.isConnected {
                    Section {
                        ConnectionStatusRow(state: viewModel.client.state, macName: viewModel.client.snapshot?.macName ?? String(localized: "the Mac"),
                                            retry: viewModel.retry)
                    }
                }
                ForEach(viewModel.sections) { section in
                    Section {
                        if section.threads.isEmpty && section.teams.isEmpty {
                            Text("No threads yet")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(section.threads) { thread in
                            NavigationLink(value: thread.id) {
                                ThreadRow(thread: thread, account: viewModel.account(for: thread), isLive: viewModel.client.isConnected)
                            }
                            .modifier(HideActions(viewModel: viewModel, thread: thread))
                        }
                        .onMove(perform: viewModel.canReorder ? { viewModel.move(in: section, from: $0, to: $1) } : nil)
                    } header: {
                        ProjectHeader(project: section.project, isCreating: viewModel.creatingIn == section.project.id,
                                      canHide: viewModel.client.hidesItems && viewModel.client.isConnected,
                                      setHidden: { viewModel.setHidden(section.project, $0) },
                                      isOrdered: viewModel.canReorder && viewModel.isOrdered(section.project),
                                      sortByActivity: { viewModel.sortByActivity(section.project) }) {
                            Task { await viewModel.newThread(in: section.project) }
                        }
                    }
                    ForEach(section.teams) { group in
                        Section {
                            ForEach(group.threads) { thread in
                                NavigationLink(value: thread.id) {
                                    ThreadRow(thread: thread, account: viewModel.account(for: thread), isLive: viewModel.client.isConnected,
                                              task: group.team.members.first { $0.threadId == thread.id }?.task)
                                }
                                .modifier(HideActions(viewModel: viewModel, thread: thread))
                            }
                        } header: {
                            TeamHeader(team: group.team, projectName: section.project.name)
                        }
                    }
                }
                if viewModel.hiddenCount > 0 && viewModel.searchText.isEmpty {
                    Section {
                        Button(viewModel.showHidden ? String(localized: "Don't show hidden") : String(localized: "Show hidden (\(viewModel.hiddenCount))"),
                               systemImage: viewModel.showHidden ? "eye.slash" : "eye") {
                            withAnimation { viewModel.showHidden.toggle() }
                        }
                        .font(.subheadline)
                    }
                }
            }
            // With nothing hidden left, «show hidden» goes off: what you hide next leaves the list.
            .onChange(of: viewModel.hiddenCount) { _, count in if count == 0 { viewModel.showHidden = false } }
            .environment(\.editMode, $editMode)
            .onChange(of: viewModel.canReorder) { _, can in if !can { editMode = .inactive } }
            .listStyle(.insetGrouped)
            .searchable(text: $viewModel.searchText, prompt: "Search threads")
            .refreshable { await viewModel.refresh() }
            .overlay {
                if viewModel.sections.isEmpty && (viewModel.hiddenCount == 0 || !viewModel.searchText.isEmpty) {
                    if viewModel.searchText.isEmpty {
                        ContentUnavailableView("No projects", systemImage: "folder",
                                               description: Text("Add a project on \(viewModel.client.snapshot?.macName ?? String(localized: "the Mac")) and it will show up here."))
                    } else {
                        ContentUnavailableView.search(text: viewModel.searchText)
                    }
                }
            }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if viewModel.canReorder || editMode.isEditing {
            ToolbarItem(placement: .topBarTrailing) {
                if editMode.isEditing {
                    Button("Done") { withAnimation { editMode = .inactive } }
                        .fontWeight(.semibold)
                } else {
                    Button("Reorder", systemImage: "arrow.up.arrow.down") { withAnimation { editMode = .active } }
                }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                Section("New thread in…") {
                    ForEach(viewModel.projects) { project in
                        Button(project.name, systemImage: "folder") {
                            Task { await viewModel.newThread(in: project) }
                        }
                    }
                }
            } label: {
                Label("New thread", systemImage: "square.and.pencil")
            }
            .disabled(viewModel.projects.isEmpty || !viewModel.client.isConnected)
        }
        if hosts.count > 1 {
            // Several hosts (the Mac, a home server…): switch between them here.
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    ForEach(hosts, id: \.serverId) { host in
                        Button {
                            viewModel.client.switchHost(to: host.serverId)
                        } label: {
                            if host.serverId == viewModel.client.pairing?.serverId {
                                Label(host.name, systemImage: "checkmark")
                            } else {
                                Text(host.name)
                            }
                        }
                    }
                } label: {
                    Label(viewModel.client.pairing?.name ?? "Host", systemImage: "server.rack")
                        .labelStyle(.titleAndIcon)
                }
            }
        }
        if viewModel.runningCount > 0 && viewModel.client.isConnected {
            ToolbarItem(placement: .topBarLeading) {
                Label("\(viewModel.runningCount) working", systemImage: "circle.dotted")
                    .labelStyle(.titleAndIcon)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .symbolEffect(.rotate, options: .repeat(.continuous))
            }
        }
    }
}

/// Swipe a thread (or touch and hold it) to hide it, or to show it again.
private struct HideActions: ViewModifier {
    let viewModel: ThreadListViewModel
    let thread: RemoteThreadSummary

    func body(content: Content) -> some View {
        let hidden = viewModel.isHidden(thread)
        if viewModel.client.hidesItems && viewModel.client.isConnected {
            content
                .opacity(hidden ? 0.55 : 1)
                .swipeActions(edge: .trailing) { button(hidden) }
                .contextMenu { button(hidden) }
        } else {
            content.opacity(hidden ? 0.55 : 1)
        }
    }

    @ViewBuilder
    private func button(_ hidden: Bool) -> some View {
        // A thread hidden with its project is shown again by showing the project.
        if thread.hidden == true {
            Button("Show thread", systemImage: "eye") { viewModel.setHidden(thread, false) }
                .tint(.blue)
        } else if !hidden {
            Button("Hide thread", systemImage: "eye.slash") { viewModel.setHidden(thread, true) }
                .tint(.gray)
        }
    }
}

private struct ProjectHeader: View {
    let project: RemoteProject
    let isCreating: Bool
    var canHide = false
    var setHidden: (Bool) -> Void = { _ in }
    /// Its threads are in an order you gave them: the menu offers going back to newest first.
    var isOrdered = false
    var sortByActivity: () -> Void = {}
    let newThread: () -> Void

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 1) {
                Text(project.name)
                Text(project.path)
                    .font(.caption2)
                    .textCase(nil)
                    .foregroundStyle(.tertiary)
            }
            Spacer()
            if isCreating {
                ProgressView()
            } else if canHide || isOrdered {
                // A tap starts a thread; touch and hold for the project's menu (a section header takes no context menu).
                Menu {
                    Button("New thread in \(project.name)", systemImage: "square.and.pencil", action: newThread)
                    if isOrdered {
                        Button("Sort by recent activity", systemImage: "clock.arrow.circlepath", action: sortByActivity)
                    }
                    if canHide {
                        if project.hidden == true {
                            Button("Show project", systemImage: "eye") { setHidden(false) }
                        } else {
                            Button("Hide project", systemImage: "eye.slash") { setHidden(true) }
                        }
                    }
                } label: {
                    Label("New thread in \(project.name)", systemImage: "plus")
                        .labelStyle(.iconOnly)
                } primaryAction: {
                    newThread()
                }
            } else {
                Button("New thread in \(project.name)", systemImage: "plus", action: newThread)
                    .labelStyle(.iconOnly)
            }
        }
        .opacity(project.hidden == true ? 0.55 : 1)
    }
}

private struct TintedIconLabel: LabelStyle {
    let tint: Color
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            configuration.icon.foregroundStyle(tint).imageScale(.small)
            configuration.title
        }
    }
}

private struct TeamHeader: View {
    let team: RemoteTeam
    let projectName: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "person.3.sequence")
            VStack(alignment: .leading, spacing: 1) {
                Text("Team · \(projectName)")
                Text(team.goal.split(separator: "\n").first.map(String.init) ?? team.goal)
                    .font(.caption2)
                    .textCase(nil)
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
            }
            Spacer()
            if let count = team.milestones?.count, count > 0, !team.isPaused {
                Text("\(team.milestonesDone)/\(count) milestones")
                    .textCase(nil)
                    .monospacedDigit()
                    .foregroundStyle(.green)
            }
            if team.isPaused {
                Label("Paused", systemImage: "pause.circle.fill")
                    .labelStyle(.titleAndIcon)
                    .textCase(nil)
                    .foregroundStyle(.orange)
            }
        }
    }
}

struct ThreadRow: View {
    let thread: RemoteThreadSummary
    let account: RemoteAccount?
    /// Without a connection the agent state could be old, so it isn't shown.
    var isLive = true
    /// What the team member is on (team threads only).
    var task: RemoteTeamMember.Task?

    /// A team thread's title without its "Name · " prefix (the chip already says who it is).
    private var title: String {
        guard let name = thread.team?.name, thread.title.hasPrefix(name + " · ") else { return thread.title }
        return String(thread.title.dropFirst(name.count + 3))
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ProviderBadge(account: account, size: 28)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    // A team member is named by its role (the team's goal is in the section header).
                    if let team = thread.team {
                        Label(team.name, systemImage: team.role.symbol)
                            .labelStyle(TintedIconLabel(tint: team.role.color))
                            .font(.headline)
                            .lineLimit(1)
                    } else {
                        Text(title)
                            .font(.headline)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    Text(thread.updatedAt, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if let line = task?.line {
                    Text(line)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                } else if let preview = thread.preview, !preview.isEmpty, thread.attention == nil || !isLive {
                    Text(MarkdownInline.plain(preview))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if !isLive {
                    EmptyView()
                } else if let attention = thread.attention, !thread.needsApproval {
                    Label(attention.text ?? String(localized: "Wrote to you"), systemImage: "text.bubble.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tint)
                        .lineLimit(2)
                } else if thread.needsApproval {
                    Label("Waiting for your approval", systemImage: "hand.raised.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.orange)
                } else if thread.isRunning {
                    Label("Working…", systemImage: "circle.dotted")
                        .font(.caption)
                        .foregroundStyle(.tint)
                        .symbolEffect(.rotate, options: .repeat(.continuous))
                } else if thread.isWaiting == true {
                    Label("Waiting for a background task", systemImage: "clock")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}
