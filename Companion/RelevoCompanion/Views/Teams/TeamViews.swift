import SwiftUI
import RelevoProtocol
import RelevoMarkdown

// Teams of agents (Relevo hosts): an orchestrator, executors and a researcher, each in its own thread.

extension RemoteTeamRole {
    var color: Color {
        switch self {
        case .orchestrator: .orange
        case .executor: .blue
        case .researcher: .green
        case .relevo, .team: .secondary
        }
    }
}

extension RemoteTeamMember.Task {
    /// "en curso · Arreglar el shader", "hecha", "bloqueado"…
    var line: String? {
        let parts = [state, text].compactMap { $0?.isEmpty == false ? $0 : nil }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// "Orchestrator" / "Executor 1" with the role's icon and colour.
struct RoleChip: View {
    let role: RemoteTeamRole
    let name: String

    var body: some View {
        Label(name, systemImage: role.symbol)
            .labelStyle(.titleAndIcon)
            .font(.caption2.weight(.semibold))
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .foregroundStyle(role.color)
            .background(role.color.opacity(0.14), in: Capsule())
    }
}

/// What a member is doing now, from its thread.
struct MemberState: View {
    let thread: RemoteThreadSummary?
    /// Paused by you: shown once it isn't working (a turn it was in, it finishes).
    var paused = false

    var body: some View {
        if paused && thread?.isRunning != true && thread?.needsApproval != true {
            Image(systemName: "pause.circle").foregroundStyle(.secondary)
        } else if thread?.needsApproval == true {
            Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
        } else if thread?.attention != nil {
            Image(systemName: "text.bubble.fill").foregroundStyle(.tint)
        } else if thread?.isRunning == true {
            ProgressView().controlSize(.mini)
        } else if thread?.isWaiting == true {
            Image(systemName: "clock").foregroundStyle(.secondary)
        }
    }
}

/// A message another agent of the team (or Relevo) sent to this thread: who, what kind, when.
struct AgentMessageRow: View {
    let item: RemoteItem
    let sender: RemoteSender
    let currentThread: UUID
    let expanded: Set<String>
    let toggle: (String) -> Void
    var roles: [String: RemoteTeamRole] = [:]
    /// Sent by this thread's agent to `sender` (its report to the orchestrator), not received from it.
    var outgoing = false

    /// Short messages show whole; longer ones fold to a few lines (tap to read them).
    private var isLong: Bool { item.text.count > 220 || item.text.split(whereSeparator: \.isNewline).count > 3 }
    private var isExpanded: Bool { expanded.contains(item.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: outgoing ? "arrow.up.right" : sender.role.symbol)
                    .foregroundStyle(sender.role.color)
                if outgoing { Text("To") }
                Text(sender.name)
                    .fontWeight(.semibold)
                    .foregroundStyle(.primary)
                if let label = sender.label { Text("· \(label)") }
                Text(item.date, format: .dateTime.hour().minute())
                    .monospacedDigit()
                    .foregroundStyle(.tertiary)
                Spacer(minLength: 4)
                if let id = sender.threadId, id != currentThread {
                    NavigationLink(value: id) {
                        Text("View thread")
                    }
                    .font(.caption.weight(.medium))
                }
                if isLong {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            if isLong && !isExpanded {
                Text(Self.folded(item.text))
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ReplyWithOrders(text: item.text, itemId: item.id, expanded: expanded, toggle: toggle, roles: roles)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(sender.role.color.opacity(0.07), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14)
                .fill(sender.role.color.opacity(0.6))
                .frame(width: 3)
        }
        .contentShape(.rect)
        .onTapGesture {
            guard isLong else { return }
            withAnimation(.snappy(duration: 0.2)) { toggle(item.id) }
        }
        .accessibilityAction(named: isExpanded ? "Collapse" : "Expand") { if isLong { toggle(item.id) } }
    }

    /// The opening lines without tags or markdown marks.
    static func folded(_ text: String) -> String {
        let plain = AgentOrder.segments(in: text).map { segment -> String in
            switch segment {
            case .text(let t): t
            case .order(let o): o.title + ": " + o.body
            }
        }.joined(separator: "\n")
        return plain.split(whereSeparator: \.isNewline)
            .map { AgentOrder.preview(String($0)) }
            .filter { !$0.isEmpty }
            .prefix(3)
            .joined(separator: " ")
    }
}

/// The team's members under the title of each of their threads: tap one to go to its thread.
struct TeamStrip: View {
    let team: RemoteTeam
    let currentThread: UUID
    let client: CompanionClient
    let showTeam: () -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button(action: showTeam) {
                    HStack(spacing: 5) {
                        Label(team.isPaused ? "Paused" : "Team", systemImage: team.isPaused ? "pause.circle.fill" : "person.3.sequence")
                        if let held = team.heldList?.count, held > 0 {
                            Text("· \(held) held")
                                .foregroundStyle(.orange)
                        }
                        if let count = team.milestones?.count, count > 0 {
                            Text("\(team.milestonesDone)/\(count)")
                                .monospacedDigit()
                                .foregroundStyle(.green)
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(team.isPaused ? .orange : .secondary)
                }
                .buttonStyle(.plain)
                // The orchestrator's open requests to you, from any other thread of the team.
                if client.pinsAsks, let asks = team.asks, !asks.isEmpty, let lead = team.lead, lead.threadId != currentThread {
                    NavigationLink(value: lead.threadId) {
                        Label("Asks you · \(asks.count)", systemImage: "pin.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.orange)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(.orange.opacity(0.16), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
                ForEach(team.members) { member in
                    let thread = client.snapshot?.threads.first { $0.id == member.threadId }
                    let chip = HStack(spacing: 4) {
                        Image(systemName: member.role.symbol)
                            .foregroundStyle(member.role.color)
                        Text(member.name)
                            .lineLimit(1)
                        ProviderBadge(account: client.account(member.accountId), size: 13)
                        MemberState(thread: thread, paused: member.paused == true)
                    }
                    .font(.caption)
                    .opacity(member.paused == true ? 0.6 : 1)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    if member.threadId == currentThread {
                        chip
                            .fontWeight(.semibold)
                            .background(member.role.color.opacity(0.16), in: Capsule())
                    } else {
                        NavigationLink(value: member.threadId) { chip }
                            .buttonStyle(.plain)
                            .background(.fill.quaternary, in: Capsule())
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
        }
        .background(.bar)
    }
}

/// The whole team: goal, each member with its model and task, and pause / resume.
struct TeamSheet: View {
    let teamId: String
    let client: CompanionClient
    let open: (UUID) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var editing = false

    private var team: RemoteTeam? { client.snapshot?.hostTeams?.first { $0.id == teamId } }
    /// Relevo hosts with teams take `updateTeam` (the Mac app has none).
    private var canEdit: Bool { client.snapshot?.hostFeatures?.contains("teams") == true }
    /// Hosts that pause one agent at a time, to save quota.
    private var canPause: Bool { client.snapshot?.hostFeatures?.contains("teamMemberPause") == true }

    /// A paused agent stays in the team, but the orchestrator can't give it anything; what it is doing, it finishes.
    private func setPaused(_ member: RemoteTeamMember, _ paused: Bool) {
        client.send(.updateTeam(teamId: teamId, changes: RemoteTeamChanges(members: [.init(threadId: member.threadId, paused: paused)])))
    }

    var body: some View {
        NavigationStack {
            List {
                if let team {
                    Section("Goal") {
                        Text(team.goal)
                            .font(.callout)
                            .textSelection(.enabled)
                    }
                    Section {
                        ForEach(team.members) { member in
                            Button {
                                dismiss()
                                open(member.threadId)
                            } label: {
                                MemberRow(member: member, account: client.account(member.accountId),
                                          thread: client.snapshot?.threads.first { $0.id == member.threadId })
                            }
                            .buttonStyle(.plain)
                            .swipeActions(edge: .trailing) {
                                if canPause, member.role != .orchestrator {
                                    if member.paused == true {
                                        Button("Resume", systemImage: "play.fill") { setPaused(member, false) }
                                            .tint(.green)
                                    } else {
                                        Button("Pause", systemImage: "pause.fill") { setPaused(member, true) }
                                            .tint(.orange)
                                    }
                                }
                            }
                            .contextMenu {
                                if canPause, member.role != .orchestrator {
                                    if member.paused == true {
                                        Button("Resume \(member.name)", systemImage: "play.fill") { setPaused(member, false) }
                                    } else {
                                        Button("Pause \(member.name)", systemImage: "pause.fill") { setPaused(member, true) }
                                    }
                                }
                            }
                        }
                    } header: {
                        HStack {
                            Text("Agents")
                            Spacer()
                            if let total = TeamSpend.total(team) { Text("\(total) today").textCase(nil) }
                        }
                    } footer: {
                        if canEdit {
                            Text(canPause ? LocalizedStringKey("Swipe an agent to pause it: it stays in the team but gets nothing and spends no quota; what it is doing now, it finishes. Edit changes names, models, reasoning, instructions and who is in the team. The plan for when the quota runs out, the auditor and the periodic tasks, from Relevo on the computer.") : LocalizedStringKey("Edit changes names, models, reasoning, instructions and who is in the team. The plan for when the quota runs out, the auditor and the periodic tasks, from Relevo on the computer."))
                        } else {
                            Text("Change names, models or the plan for when the quota runs out from Relevo on the computer.")
                        }
                    }
                    if let held = team.heldList, !held.isEmpty {
                        HeldSection(team: team, held: held, client: client)
                    }
                    MilestonesSection(team: team, client: client)
                    DecisionsSection(team: team, client: client)
                    if let findings = team.findings, !findings.isEmpty {
                        FindingsSection(team: team, findings: findings, client: client)
                    }
                    Section {
                        if team.isPaused {
                            Button("Resume the team", systemImage: "play.fill") { client.send(.teamAction(teamId: team.id, action: "resume")) }
                            if let held = team.held, held > 0 {
                                Text(held == 1 ? "1 message between agents is waiting" : "\(held) messages between agents are waiting")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        } else {
                            Button("Pause the team", systemImage: "pause.fill") { client.send(.teamAction(teamId: team.id, action: "pause")) }
                        }
                    } footer: {
                        Text("While paused, messages between agents wait; whatever each one is doing finishes.")
                    }
                    .disabled(!client.isConnected)
                } else {
                    ContentUnavailableView("The team no longer exists", systemImage: "person.3")
                }
            }
            .navigationTitle("Team")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if canEdit, team != nil {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Edit") { editing = true }
                            .disabled(!client.isConnected)
                    }
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .sheet(isPresented: $editing) {
                if let team { TeamEditorView(team: team, client: client) }
            }
        }
    }
}

enum TeamSpend {
    static func text(_ spend: RemoteSpend?) -> String? {
        guard let spend, spend.tokens > 0 else { return nil }
        let tokens = TurnUsageLine.short(spend.tokens) + " tokens"
        guard let cost = spend.cost, cost > 0 else { return tokens }
        return tokens + " · " + (spend.estimated == true ? "≈ " : "") + TurnUsageLine.usd(cost)
    }

    static func total(_ team: RemoteTeam) -> String? {
        let cost = team.members.compactMap { $0.today?.cost }.reduce(0, +)
        let tokens = team.members.compactMap { $0.today?.tokens }.reduce(0, +)
        if cost > 0 { return (team.members.contains { $0.today?.estimated == true } ? "≈ " : "") + TurnUsageLine.usd(cost) }
        return tokens > 0 ? TurnUsageLine.short(tokens) + " tokens" : nil
    }
}

/// The goal's milestones with the team's progress. Tap one to mark it done or pending.
private struct MilestonesSection: View {
    let team: RemoteTeam
    let client: CompanionClient
    @State private var draft = ""

    var body: some View {
        let list = team.milestones ?? []
        Section {
            if !list.isEmpty {
                ProgressView(value: Double(team.milestonesDone), total: Double(list.count))
                    .tint(.green)
            }
            ForEach(list) { milestone in
                Button {
                    client.send(.teamMemory(teamId: team.id, kind: "milestone", add: nil, remove: nil, toggle: String(milestone.id)))
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: milestone.done ? "checkmark.circle.fill" : milestone.id == team.currentMilestone?.id ? "largecircle.fill.circle" : "circle")
                            .foregroundStyle(milestone.done ? .green : .secondary)
                        Text(milestone.text)
                            .font(.callout)
                            .fontWeight(milestone.id == team.currentMilestone?.id ? .semibold : .regular)
                            .foregroundStyle(milestone.done ? .secondary : .primary)
                            .strikethrough(milestone.done, color: .secondary)
                    }
                }
                .buttonStyle(.plain)
                .disabled(!client.isConnected)
                .swipeActions {
                    Button("Remove", systemImage: "trash", role: .destructive) {
                        client.send(.teamMemory(teamId: team.id, kind: "milestone", add: nil, remove: String(milestone.id), toggle: nil))
                    }
                }
            }
            HStack {
                TextField("Add a milestone", text: $draft, axis: .vertical)
                    .lineLimit(1...3)
                    .submitLabel(.done)
                    .onSubmit(add)
                Button("Add", systemImage: "plus.circle.fill", action: add)
                    .labelStyle(.iconOnly)
                    .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !client.isConnected)
            }
        } header: {
            HStack {
                Text("Milestones")
                Spacer()
                if !list.isEmpty { Text("\(team.milestonesDone)/\(list.count)").textCase(nil) }
            }
        } footer: {
            Text("The steps towards the goal. The orchestrator writes them and marks the ones reached; tap one to change it yourself.")
        }
    }

    private func add() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        client.send(.teamMemory(teamId: team.id, kind: "milestone", add: text, remove: nil, toggle: nil))
        draft = ""
    }
}

/// Messages held while the team was paused: send or drop each one (many go stale).
private struct HeldSection: View {
    let team: RemoteTeam
    let held: [RemoteHeldMessage]
    let client: CompanionClient

    var body: some View {
        Section {
            ForEach(held) { message in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 4) {
                        Text("\(message.from) → \(message.to)").fontWeight(.semibold)
                        if let label = message.label { Text("· \(label)") }
                        Spacer()
                        if let at = message.at { Text(at, format: .dateTime.hour().minute()).monospacedDigit() }
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    Text(message.text)
                        .font(.callout)
                        .lineLimit(6)
                    HStack {
                        Button("Send", systemImage: "paperplane") { client.send(.teamHeld(teamId: team.id, id: message.id, action: "send")) }
                            .buttonStyle(.borderedProminent)
                        Button("Discard", systemImage: "trash", role: .destructive) { client.send(.teamHeld(teamId: team.id, id: message.id, action: "discard")) }
                            .buttonStyle(.bordered)
                    }
                    .controlSize(.small)
                    .disabled(!client.isConnected)
                }
                .padding(.vertical, 2)
            }
        } header: {
            Label("Held (\(held.count))", systemImage: "pause.circle")
                .foregroundStyle(.orange)
        } footer: {
            Text("They weren't delivered because the team was paused. If you discard an order, the orchestrator is told.")
        }
    }
}

/// What the researcher found, kept so nobody searches for it again.
private struct FindingsSection: View {
    let team: RemoteTeam
    let findings: [RemoteTeamFinding]
    let client: CompanionClient

    var body: some View {
        Section("Researched") {
            ForEach(findings.reversed()) { finding in
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(finding.summary)
                            .font(.caption)
                            .textSelection(.enabled)
                        ForEach(finding.links ?? [], id: \.self) { link in
                            if let url = URL(string: link) {
                                Link(link.replacingOccurrences(of: "https://", with: ""), destination: url)
                                    .font(.caption2)
                                    .lineLimit(1)
                            }
                        }
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(finding.topic)
                            .font(.callout)
                            .lineLimit(2)
                        if let at = finding.at {
                            Text(at, format: .dateTime.day().month(.abbreviated).hour().minute())
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                    }
                }
                .swipeActions {
                    Button("Remove", systemImage: "trash", role: .destructive) {
                        client.send(.teamMemory(teamId: team.id, kind: "finding", add: nil, remove: String(finding.id), toggle: nil))
                    }
                }
            }
        }
    }
}

/// What the team decided: Relevo reminds every agent. Swipe to withdraw one, or add your own.
private struct DecisionsSection: View {
    let team: RemoteTeam
    let client: CompanionClient
    @State private var draft = ""

    var body: some View {
        Section {
            ForEach(team.decisions ?? []) { decision in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("#\(decision.id)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(decision.text)
                            .font(.callout)
                            .textSelection(.enabled)
                        Text(decision.by == "usuario" || decision.by == "user" ? String(localized: "You") : decision.by ?? "")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                }
                .swipeActions {
                    Button("Withdraw", systemImage: "trash", role: .destructive) {
                        client.send(.teamDecisions(teamId: team.id, add: nil, remove: String(decision.id)))
                    }
                    .disabled(!client.isConnected)
                }
            }
            HStack {
                TextField("Add a decision", text: $draft, axis: .vertical)
                    .lineLimit(1...3)
                    .submitLabel(.done)
                    .onSubmit(add)
                Button("Add", systemImage: "plus.circle.fill", action: add)
                    .labelStyle(.iconOnly)
                    .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !client.isConnected)
            }
        } header: {
            Text("Decisions")
        } footer: {
            Text("What has already been decided. Relevo reminds every agent of it, also when one starts a new session or switches provider.")
        }
    }

    private func add() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        client.send(.teamDecisions(teamId: team.id, add: text, remove: nil))
        draft = ""
    }
}

private struct MemberRow: View {
    let member: RemoteTeamMember
    let account: RemoteAccount?
    let thread: RemoteThreadSummary?

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            ProviderBadge(account: account, size: 26)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    RoleChip(role: member.role, name: member.name)
                    Text(account.map { "\($0.name) · \($0.modelName(member.model))" } ?? "")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    MemberState(thread: thread, paused: member.paused == true)
                        .font(.caption)
                }
                if member.paused == true {
                    Label(thread?.isRunning == true ? LocalizedStringKey("Paused when this turn ends") : LocalizedStringKey("Paused: the team gives it nothing"), systemImage: "pause.circle")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if let line = member.task?.line {
                    Text(line)
                        .font(.subheadline)
                        .lineLimit(2)
                } else if let preview = thread?.preview {
                    Text(MarkdownInline.plain(preview))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if let spend = TeamSpend.text(member.today) {
                    Text("Today: \(spend)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
                if let attention = thread?.attention?.text {
                    Label(attention, systemImage: "text.bubble.fill")
                        .font(.caption)
                        .foregroundStyle(.tint)
                        .lineLimit(2)
                }
            }
        }
        .contentShape(Rectangle())
    }
}
