import SwiftUI
import RelevoProtocol

/// Editing a team from the iPhone (Relevo hosts), as on the computer: its goal, each agent's name, subscription,
/// model, reasoning and instructions, who joins and who leaves, its daily budget and its switches. Nothing changes
/// until «Save», and then all at once; the orchestrator is told what changed. Each thread keeps its history and
/// its session (changing provider passes the context on, like a handoff).
struct TeamEditorView: View {
    let team: RemoteTeam
    let client: CompanionClient
    @Environment(\.dismiss) private var dismiss

    /// One agent as it will be: a member of the team or one joining it.
    struct Agent: Identifiable, Hashable {
        /// Its thread, or a new id for one joining.
        var id: UUID
        var isNew = false
        var role: RemoteTeamRole
        var name: String
        var accountId: UUID?
        var model: String
        /// "" = the model's own.
        var effort: String
        var notes: String
        var leaves = false
    }

    @State private var goal: String
    @State private var agents: [Agent]
    @State private var budget: String
    @State private var budgetAction: String
    @State private var guardOn: Bool
    @State private var leadApproves: Bool
    @State private var saving = false
    @State private var error: String?
    private let original: [UUID: Agent]

    init(team: RemoteTeam, client: CompanionClient) {
        self.team = team
        self.client = client
        let fallback = client.snapshot?.accounts.first { $0.hidden != true && $0.status?.loggedIn != false }?.id
        let list = team.members.map { m in
            Agent(id: m.threadId, role: m.role, name: m.name, accountId: m.accountId ?? fallback, model: m.model ?? "default",
                  effort: m.effort ?? "", notes: m.notes ?? "")
        }
        original = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
        _goal = State(initialValue: team.goal)
        _agents = State(initialValue: list)
        _budget = State(initialValue: team.budget.map { Self.amount($0.usd) } ?? "")
        _budgetAction = State(initialValue: team.budget?.action ?? "pause")
        _guardOn = State(initialValue: team.guard != false)
        _leadApproves = State(initialValue: team.leadApproves != false)
    }

    private func has(_ feature: String) -> Bool { client.snapshot?.hostFeatures?.contains(feature) == true }
    private var executors: Int { agents.filter { $0.role == .executor && !$0.leaves }.count }
    private var hasResearcher: Bool { agents.contains { $0.role == .researcher && !$0.leaves } }
    /// The orchestrator can't leave (dissolve the team instead), nor the last executor.
    private func canLeave(_ agent: Agent) -> Bool { agent.role == .researcher || (agent.role == .executor && (agent.leaves || executors > 1)) }

    var body: some View {
        NavigationStack {
            Form {
                Section("Goal") {
                    TextField("What the team has to achieve", text: $goal, axis: .vertical)
                        .lineLimit(2...10)
                }
                Section {
                    ForEach($agents) { $agent in
                        if agent.leaves {
                            HStack {
                                RoleChip(role: agent.role, name: agent.name)
                                Text("Leaves the team")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                Spacer()
                                Button("Undo") { agent.leaves = false }
                                    .font(.subheadline)
                            }
                        } else {
                            NavigationLink {
                                AgentEditor(agent: $agent, client: client, canRename: has("teamRename") && !agent.isNew,
                                            efforts: has("effortSwitch"), canLeave: canLeave(agent)) { leave(agent) }
                            } label: {
                                AgentSummary(agent: agent, account: client.account(agent.accountId))
                            }
                            .swipeActions(edge: .trailing) {
                                if canLeave(agent) {
                                    Button(agent.isNew ? "Remove" : "Remove from the team", systemImage: "person.badge.minus", role: .destructive) { leave(agent) }
                                }
                            }
                        }
                    }
                    if executors < 4 {
                        Button("Add executor", systemImage: "plus") { join(.executor) }
                    }
                    if !hasResearcher {
                        Button("Add researcher", systemImage: "plus") { join(.researcher) }
                    }
                } header: {
                    Text("Agents")
                } footer: {
                    Text("Tap one to change its name, model or instructions. Whoever leaves keeps its thread as a normal one.")
                }
                if has("teamBudget") || has("guard") || has("leadApproves") {
                    Section {
                        if has("teamBudget") {
                            LabeledContent("Daily budget") {
                                HStack(spacing: 4) {
                                    TextField("No limit", text: $budget)
                                        .keyboardType(.decimalPad)
                                        .multilineTextAlignment(.trailing)
                                    Text("USD").foregroundStyle(.secondary)
                                }
                            }
                            if Double(budget.replacingOccurrences(of: ",", with: ".")) ?? 0 > 0 {
                                Picker("Past it", selection: $budgetAction) {
                                    Text("Pause the team").tag("pause")
                                    Text("Cut costs").tag("light")
                                }
                            }
                        }
                        if has("guard") {
                            Toggle("Guardrail", isOn: $guardOn)
                        }
                        if has("leadApproves") {
                            Toggle("The orchestrator decides permissions", isOn: $leadApproves)
                        }
                    } header: {
                        Text("Settings")
                    } footer: {
                        Text("Budget in API-equivalent cost; cutting costs moves the orchestrator and the researcher to light models. The guardrail stops recursive deletions, git discards and writes outside the project and asks you. The orchestrator allows the others what fits their task and passes the sensitive permissions on to you.")
                    }
                }
                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                    }
                }
            }
            .navigationTitle("Edit the team")
            .navigationBarTitleDisplayMode(.inline)
            .disabled(saving)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving {
                        ProgressView()
                    } else {
                        Button("Save") { Task { await save() } }
                            .disabled(!changed || !client.isConnected)
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                if saving && agents.contains(where: { $0.isNew && $0.role == .executor }) {
                    Label("Creating its worktree… in a large repository this takes a few minutes", systemImage: "hourglass")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .padding()
                        .frame(maxWidth: .infinity)
                        .background(.bar)
                }
            }
        }
        .interactiveDismissDisabled(changed || saving)
    }

    // MARK: - Changes

    private func join(_ role: RemoteTeamRole) {
        let account = client.snapshot?.accounts.first { $0.hidden != true && $0.status?.loggedIn != false }
        let name = role == .executor ? String(localized: "New executor") : String(localized: "New researcher")
        agents.append(Agent(id: UUID(), isNew: true, role: role, name: name, accountId: account?.id,
                            model: account?.models.first { $0.hidden != true }?.id ?? "default", effort: "", notes: ""))
    }

    private func leave(_ agent: Agent) {
        guard let i = agents.firstIndex(where: { $0.id == agent.id }) else { return }
        if agent.isNew { agents.remove(at: i) } else { agents[i].leaves = true }
    }

    private static func amount(_ usd: Double) -> String {
        usd.rounded() == usd ? String(Int(usd)) : String(format: "%.2f", usd)
    }

    private var budgetValue: Double { Double(budget.replacingOccurrences(of: ",", with: ".").trimmingCharacters(in: .whitespaces)) ?? 0 }
    private var budgetChanged: Bool {
        has("teamBudget") && (budgetValue != (team.budget?.usd ?? 0) || (budgetValue > 0 && budgetAction != (team.budget?.action ?? "pause")))
    }
    private var guardChanged: Bool { has("guard") && guardOn != (team.guard != false) }
    private var leadChanged: Bool { has("leadApproves") && leadApproves != (team.leadApproves != false) }

    /// What `updateTeam` gets: only what differs from the team as it was.
    private var changes: RemoteTeamChanges {
        var c = RemoteTeamChanges()
        let goal = goal.trimmingCharacters(in: .whitespacesAndNewlines)
        if !goal.isEmpty, goal != team.goal { c.goal = goal }
        var members: [RemoteTeamChanges.Member] = []
        for agent in agents where !agent.isNew && !agent.leaves {
            guard let before = original[agent.id] else { continue }
            var m = RemoteTeamChanges.Member(threadId: agent.id)
            let name = agent.name.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            if has("teamRename"), name != before.name { m.name = name }
            if agent.accountId != before.accountId || agent.model != before.model || agent.effort != before.effort {
                // Both: the host reads a missing model as the default one.
                m.accountId = agent.accountId
                m.model = agent.model
                if has("effortSwitch") { m.effort = agent.effort }
            }
            if agent.notes != before.notes { m.notes = agent.notes }
            if m != RemoteTeamChanges.Member(threadId: agent.id) { members.append(m) }
        }
        if !members.isEmpty { c.members = members }
        let leaving = agents.filter { $0.leaves }.map(\.id)
        if !leaving.isEmpty { c.remove = leaving }
        func joining(_ a: Agent) -> RemoteTeamChanges.NewMember? {
            guard let account = a.accountId else { return nil }
            return .init(accountId: account, model: a.model, effort: a.effort.isEmpty ? nil : a.effort,
                         notes: a.notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : a.notes)
        }
        let executors = agents.filter { $0.isNew && $0.role == .executor }.compactMap(joining)
        let researcher = agents.first { $0.isNew && $0.role == .researcher }.flatMap(joining)
        if !executors.isEmpty || researcher != nil { c.add = .init(executors: executors.isEmpty ? nil : executors, researcher: researcher) }
        if budgetChanged { c.budget = RemoteTeamBudget(usd: budgetValue, action: budgetAction) }
        return c
    }

    private var changed: Bool { !changes.isEmpty || guardChanged || leadChanged }

    private func save() async {
        let names = agents.filter { !$0.leaves && !$0.isNew }.map { $0.name.trimmingCharacters(in: .whitespaces).lowercased() }
        if names.contains("") { error = String(localized: "Each agent needs a name"); return }
        if Set(names).count != names.count { error = String(localized: "Two agents cannot have the same name"); return }
        error = nil
        saving = true
        defer { saving = false }
        let teamId = team.id
        if guardChanged, let e = await client.request({ .setGuard(teamId: teamId, on: guardOn, requestId: $0) }) { error = e; return }
        if leadChanged, let e = await client.request({ .setLeadApproves(teamId: teamId, on: leadApproves, requestId: $0) }) { error = e; return }
        let changes = changes
        if !changes.isEmpty {
            // A new executor's worktree can take minutes in a big repository.
            let making = !(changes.add?.executors ?? []).isEmpty
            if let e = await client.request(timeout: making ? .seconds(25 * 60) : .seconds(60), { .updateTeam(teamId: teamId, changes: changes, requestId: $0) }) {
                error = e
                return
            }
        }
        client.toast = String(localized: "Team updated")
        dismiss()
    }
}

/// An agent's row in the editor: its role, name and what it runs on.
private struct AgentSummary: View {
    let agent: TeamEditorView.Agent
    let account: RemoteAccount?

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            ProviderBadge(account: account, size: 26)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    RoleChip(role: agent.role, name: agent.name)
                    if agent.isNew {
                        Text("New").font(.caption2.weight(.semibold)).foregroundStyle(.green)
                    }
                }
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                let notes = agent.notes.split(whereSeparator: \.isNewline).joined(separator: " ")
                if !notes.isEmpty {
                    Text(notes)
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }
        }
    }

    private var summary: String {
        var parts = [account?.name ?? String(localized: "No subscription"), account?.modelName(agent.model) ?? agent.model]
        if !agent.effort.isEmpty { parts.append(EffortLabel.name(agent.effort)) }
        return parts.joined(separator: " · ")
    }
}

/// One agent: name, subscription, model, reasoning and instructions.
private struct AgentEditor: View {
    @Binding var agent: TeamEditorView.Agent
    let client: CompanionClient
    let canRename: Bool
    let efforts: Bool
    let canLeave: Bool
    let leave: () -> Void
    @Environment(\.dismiss) private var dismiss

    private var accounts: [RemoteAccount] {
        (client.snapshot?.accounts ?? []).filter { ($0.hidden != true && $0.status?.loggedIn != false) || $0.id == agent.accountId }
    }
    private var account: RemoteAccount? { client.account(agent.accountId) }
    private var models: [RemoteModel] {
        let list = (account?.models ?? []).filter { $0.hidden != true || $0.id == agent.model }
        return list.contains { $0.id == agent.model } ? list : list + [RemoteModel(id: agent.model, name: account?.modelName(agent.model) ?? agent.model, detail: nil, efforts: nil, defaultEffort: nil)]
    }
    private var levels: [String] { account?.model(agent.model)?.efforts ?? [] }

    var body: some View {
        Form {
            if canRename {
                Section {
                    TextField("Name", text: $agent.name)
                        .textInputAutocapitalization(.words)
                        .autocorrectionDisabled()
                } header: {
                    Text("Name")
                } footer: {
                    Text("The orchestrator uses it to give it orders.")
                }
            }
            Section {
                Picker("Subscription", selection: Binding(get: { agent.accountId }, set: { id in
                    agent.accountId = id
                    agent.model = client.account(id)?.models.first { $0.hidden != true }?.id ?? "default"
                    agent.effort = ""
                })) {
                    ForEach(accounts) { a in
                        Text(a.availabilityNote.map { "\(a.name) · \($0)" } ?? a.name).tag(Optional(a.id))
                    }
                }
                Picker("Model", selection: Binding(get: { agent.model }, set: { id in
                    agent.model = id
                    if !(account?.model(id)?.efforts ?? []).contains(agent.effort) { agent.effort = "" }
                })) {
                    ForEach(models) { m in Text(m.name).tag(m.id) }
                }
                if efforts && !levels.isEmpty {
                    Picker("Reasoning", selection: $agent.effort) {
                        let own = account?.model(agent.model)?.defaultEffort.map { " (\(EffortLabel.name($0)))" } ?? ""
                        Text(String(localized: "Default") + own).tag("")
                        ForEach(levels, id: \.self) { e in Text(EffortLabel.name(e)).tag(e) }
                    }
                }
            } footer: {
                Text("It applies when you save; if it is in the middle of a turn, when that turn ends.")
            }
            Section {
                TextField("Its role, how to report, what to avoid… (optional)", text: $agent.notes, axis: .vertical)
                    .lineLimit(4...14)
            } header: {
                Text("Instructions for this agent")
            }
            if canLeave {
                Section {
                    Button(agent.isNew ? "Remove" : "Remove from the team", role: .destructive) {
                        leave()
                        dismiss()
                    }
                }
            }
        }
        .navigationTitle(agent.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}
