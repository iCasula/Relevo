import SwiftUI
import QuickLook
import RelevoMarkdown
import RelevoProtocol

struct ThreadDetailView: View {
    @State private var viewModel: ThreadViewModel
    /// The last line is in view (the scroll view keeps it there as output arrives; see `FollowsBottom`).
    @State private var atBottom = true
    /// Bumped to go to the last line: on sending, or from the arrow button.
    @State private var jump = 0
    @AppStorage("showTurnUsage") private var showTurnUsage = true
    @State private var showingTeam = false
    /// The conversation as one selectable text (a selection can't cross SwiftUI's separate blocks).
    @State private var selecting: NSAttributedString?
    @Environment(AppRouter.self) private var router

    init(client: CompanionClient, threadId: UUID) {
        _viewModel = State(initialValue: ThreadViewModel(client: client, threadId: threadId))
    }

    var body: some View {
        transcript
            .safeAreaInset(edge: .bottom, spacing: 0) {
                ComposerArea(viewModel: viewModel)
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if let team = viewModel.team {
                    VStack(spacing: 0) {
                        TeamStrip(team: team, currentThread: viewModel.threadId, client: viewModel.client) { showingTeam = true }
                        if !viewModel.asks.isEmpty { AsksPanel(viewModel: viewModel) }
                    }
                    .animation(.snappy, value: viewModel.asks)
                }
            }
            .sheet(isPresented: Binding(get: { selecting != nil }, set: { if !$0 { selecting = nil } })) {
                if let text = selecting { SelectableTranscriptSheet(text: text) }
            }
            .sheet(item: $viewModel.editing) { editing in
                EditMessageSheet(editing: editing) { viewModel.save(editing, text: $0) }
            }
            .sheet(isPresented: $showingTeam) {
                if let id = viewModel.team?.id {
                    TeamSheet(teamId: id, client: viewModel.client) { router.open(thread: $0) }
                        .presentationDetents([.medium, .large])
                }
            }
            .navigationTitle(viewModel.title)
            .navigationSubtitle(viewModel.subtitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarVisibility(.hidden, for: .tabBar)
            .toolbar { toolbar }
            .onAppear { viewModel.onAppear() }
            .onDisappear { viewModel.onDisappear() }
            // Paths in replies: images open here, everything else can be shown on the Mac.
            .environment(\.openURL, OpenURLAction { url in
                guard let path = FileReference.path(from: url) else { return .systemAction }
                viewModel.open(path: path)
                return .handled
            })
            .quickLookPreview($viewModel.previewURL)
            .overlay {
                if viewModel.loadingPreview {
                    ProgressView("Getting the image from the Mac…")
                        .padding(20)
                        .glassEffect(.regular, in: .rect(cornerRadius: 20))
                }
            }
            .confirmationDialog("Open on the Mac", isPresented: Binding(get: { viewModel.pathToOpenOnMac != nil },
                                                                        set: { if !$0 { viewModel.pathToOpenOnMac = nil } }),
                                titleVisibility: .visible, presenting: viewModel.pathToOpenOnMac) { path in
                Button("Show on the Mac") { viewModel.openOnMac(path) }
            } message: { path in
                Text("“\(path)” is on your Mac. Relevo will open it there (Quick Look, or the Finder if it's a folder).")
            }
            .sensoryFeedback(.warning, trigger: viewModel.pendingApprovals) { old, new in new > old }
            .sensoryFeedback(.success, trigger: viewModel.isRunning) { old, new in old && !new }
    }

    private var transcript: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                ChatTopSpacer()
                if viewModel.canLoadEarlier {
                    Button("Show earlier messages (\(viewModel.hiddenCount) more)") { viewModel.loadEarlier() }
                        .font(.caption)
                        .buttonStyle(.bordered)
                        .frame(maxWidth: .infinity)
                } else if viewModel.hiddenCount > 0 {
                    Text("\(viewModel.hiddenCount) earlier messages are only on the Mac")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity)
                }
                let headers = viewModel.authorHeaders
                ForEach(viewModel.rows) { row in
                    switch row {
                    case .item(let item):
                        TranscriptItemView(item: item, viewModel: viewModel, showsAuthor: headers.contains(item.id))
                    case .group(let group):
                        VStack(alignment: .leading, spacing: 6) {
                            ActivityGroupRow(group: group, isExpanded: viewModel.expanded.contains(group.id)) { viewModel.toggle(group) }
                            // A turn that ended on a tool: its usage shows under the folded group.
                            if showTurnUsage, !viewModel.expanded.contains(group.id), let usage = group.items.last(where: { $0.usage != nil })?.usage {
                                TurnUsageLine(usage: usage)
                            }
                        }
                    }
                }
                if viewModel.isRunning {
                    WorkingRow(text: viewModel.runtime?.statusLine)
                } else if let tasks = viewModel.runtime?.backgroundTasks, !tasks.isEmpty {
                    WaitingRow(tasks: tasks)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .followsBottom(atBottom: $atBottom, jump: jump)
        .scrollDismissesKeyboard(.interactively)
        // A tap anywhere in the conversation puts the keyboard away (links and buttons still work).
        .simultaneousGesture(TapGesture().onEnded {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        })
        // Sending always brings you back to the last line.
        .onChange(of: viewModel.sentCount) { jump += 1 }
        .overlay(alignment: .bottomTrailing) {
            ZStack {
                if !atBottom {
                    JumpToBottomButton { jump += 1 }
                        .padding(.trailing, 16)
                        .padding(.bottom, 10)
                }
            }
            .animation(.snappy(duration: 0.2), value: atBottom)
        }
        .overlay {
            if viewModel.isLoading {
                ProgressView("Loading conversation…")
            } else if viewModel.items.isEmpty {
                ContentUnavailableView("No messages yet", systemImage: "bubble.left.and.text.bubble.right",
                                       description: Text("Ask for a change, ask a question or start a project."))
            }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Button {
                selecting = viewModel.selectableTranscript
            } label: {
                Label("Select text", systemImage: "text.cursor")
            }
            .disabled(viewModel.items.isEmpty)
            .accessibilityHint("Opens the conversation as a single text to select several paragraphs or messages")
        }
        ToolbarItem(placement: .topBarTrailing) {
            // Each command the agent runs as its own row, or each run of them folded into one "N actions" row.
            Button {
                withAnimation(.snappy) { viewModel.showTools.toggle() }
            } label: {
                Label(viewModel.showTools ? "Group actions" : "Show each action",
                      systemImage: viewModel.showTools ? "rectangle.compress.vertical" : "rectangle.expand.vertical")
            }
            .accessibilityHint("Shows each of the agent's commands separately, or groups them into one line per run")
        }
        ToolbarItem(placement: .topBarTrailing) {
            // Values only, so the menu isn't rebuilt (and closed) each time the agent's output redraws the screen.
            RelayMenu(viewModel: viewModel,
                      items: (viewModel.runtime?.relayCandidates ?? []).compactMap { candidate in
                          viewModel.account(candidate.accountId).map {
                              RelayMenu.Item(candidate: candidate, title: "\($0.name) · \($0.modelName(candidate.model))", note: $0.availabilityNote)
                          }
                      },
                      enabled: viewModel.isConnected && !viewModel.items.isEmpty)
                .equatable()
        }
    }
}

private struct RelayMenu: View, Equatable {
    nonisolated struct Item: Equatable, Sendable {
        let candidate: RemoteCandidate
        let title: String
        let note: String?
    }
    let viewModel: ThreadViewModel
    let items: [Item]
    let enabled: Bool

    nonisolated static func == (a: RelayMenu, b: RelayMenu) -> Bool { a.items == b.items && a.enabled == b.enabled }

    var body: some View {
        Menu {
            Section("Continue with another agent") {
                if items.isEmpty {
                    Text("No other subscriptions with quota")
                }
                ForEach(items, id: \.candidate) { item in
                    Button {
                        viewModel.relay(to: item.candidate)
                    } label: {
                        Text(item.title)
                        if let note = item.note { Text(note) }
                    }
                }
            }
        } label: {
            Label("Hand over", systemImage: "arrow.triangle.2.circlepath")
        }
        .disabled(!enabled)
    }
}

/// The agent isn't working, it's waiting for something it left running (tests, a build…), and will pick up
/// on its own when it finishes.
private struct WaitingRow: View {
    let tasks: [RemoteBackgroundTask]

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
                    }
                    Text("The agent isn't working: it will pick up on its own when it finishes.")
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

/// Banners and composer pinned above the keyboard.
private struct ComposerArea: View {
    let viewModel: ThreadViewModel

    var body: some View {
        VStack(spacing: 10) {
            if let limit = viewModel.runtime?.limit {
                LimitCard(limit: limit, viewModel: viewModel)
            } else if let suggestion = viewModel.runtime?.suggestion {
                SuggestionCard(suggestion: suggestion, viewModel: viewModel)
            }
            if !viewModel.queued.isEmpty {
                QueueCard(viewModel: viewModel)
            }
            if let ask = viewModel.replyingAsk {
                ReplyingChip(ask: ask) { viewModel.replyingTo = nil }
            }
            ComposerBar(viewModel: viewModel)
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 6)
        .animation(.snappy, value: viewModel.runtime?.suggestion)
        .animation(.snappy, value: viewModel.runtime?.limit)
        .animation(.snappy, value: viewModel.queued)
        .animation(.snappy, value: viewModel.replyingTo)
    }
}
