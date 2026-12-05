import SwiftUI
import AppKit

struct SettingsView: View {
    var body: some View {
        TabView {
            AccountsSettings()
                .tabItem { Label("Subscriptions", systemImage: "person.2.crop.square.stack") }
            GeneralSettings()
                .tabItem { Label("General", systemImage: "gearshape") }
            CompanionSettings()
                .tabItem { Label("iPhone", systemImage: "iphone.gen3") }
            IntegrationsSettings()
                .tabItem { Label("Integrations", systemImage: "puzzlepiece.extension") }
        }
        .frame(width: 680, height: 500)
    }
}

struct AccountsSettings: View {
    @Environment(AppStore.self) private var store
    @State private var selection: UUID?

    var body: some View {
        HSplitView {
            VStack(spacing: 0) {
                List(selection: $selection) {
                    ForEach(store.accounts) { account in
                        HStack(spacing: 8) {
                            ProviderBadge(kind: account.kind, size: 18)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(account.name)
                                Text(store.status[account.id]?.email ?? account.kind.displayName)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            Spacer()
                            if !account.enabled {
                                Image(systemName: "pause.circle").foregroundStyle(.tertiary)
                            } else if store.status[account.id]?.loggedIn == true {
                                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                            } else if store.status[account.id]?.loggedIn == false {
                                Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange)
                            }
                        }
                        .tag(account.id)
                    }
                }
                Divider()
                HStack(spacing: 4) {
                    let missing = ProviderKind.allCases.filter { kind in !store.accounts.contains { $0.kind == kind } }
                    Menu {
                        ForEach(missing) { kind in
                            Button(kind.displayName) { store.addAccount(kind); selection = store.accounts.last?.id }
                        }
                    } label: {
                        Image(systemName: "plus")
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .disabled(missing.isEmpty)
                    .help(missing.isEmpty ? "You already have a subscription from each provider (one per provider)" : "Add provider")
                    Button {
                        if let id = selection { store.removeAccount(id); selection = store.accounts.first?.id }
                    } label: {
                        Image(systemName: "minus")
                    }
                    .buttonStyle(.borderless)
                    .disabled(selection == nil)
                    Spacer()
                    Button("Detect CLIs") { store.detectAccountsMerge() }
                        .buttonStyle(.borderless)
                        .font(.caption)
                }
                .padding(8)
            }
            .frame(minWidth: 210, maxWidth: 240)

            Group {
                if let id = selection, let account = store.account(id) {
                    AccountEditor(account: account)
                        .id(account.id)
                } else {
                    VStack(spacing: 8) {
                        Text("Choose a subscription")
                            .foregroundStyle(.secondary)
                        Text("Relevo uses each CLI's official sign-in (OAuth): Claude Code, Codex, Antigravity, Kimi Code, ZCode and Grok Build. One subscription per provider; you don't need API keys.")
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: 300)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(minWidth: 400, maxWidth: .infinity, maxHeight: .infinity)
        }
        .onAppear { if selection == nil { selection = store.accounts.first?.id } }
    }
}

struct AccountEditor: View {
    @Environment(AppStore.self) private var store
    let account: Account
    @State private var name = ""
    @State private var configDir = ""
    @State private var binaryPath = ""
    @State private var apiKey = ""
    @State private var hasKey = false

    var body: some View {
        let s = store.status[account.id]
        let launch = Binaries.launch(for: account)
        Form {
            Section {
                HStack(spacing: 10) {
                    ProviderBadge(kind: account.kind, size: 30)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(account.kind.displayName).font(.headline)
                        AccountStatusLabel(account: account)
                    }
                    Spacer()
                    Toggle("Enabled", isOn: Binding(get: { account.enabled }, set: { v in store.updateAccount(account.id) { $0.enabled = v } }))
                        .toggleStyle(.switch)
                        .labelsHidden()
                }
            }
            if account.kind.usesAPIKey {
                Section("API key") {
                    HStack {
                        SecureField(hasKey ? "Saved in the Keychain (paste another one to change it)" : "sk-…", text: $apiKey)
                        Button("Save") {
                            Keychain.set(apiKey.trimmingCharacters(in: .whitespacesAndNewlines), for: Keychain.apiKeyName(account.id))
                            apiKey = ""
                            hasKey = true
                            store.refreshUsage(account.id)
                        }
                        .disabled(apiKey.trimmingCharacters(in: .whitespaces).isEmpty)
                        if hasKey {
                            Button("Delete", role: .destructive) {
                                Keychain.delete(Keychain.apiKeyName(account.id))
                                hasKey = false
                                store.refreshUsage(account.id)
                            }
                        }
                    }
                    Text("The key is only stored in your Keychain and only sent to the official \(account.kind.shortName) API.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Section(account.kind.usesAPIKey ? "Account" : "Session") {
                HStack {
                    Button {
                        store.login(account)
                    } label: {
                        Label(account.kind.usesAPIKey ? String(localized: "Create API key at \(account.kind.shortName)") : loginTitle, systemImage: account.kind.usesAPIKey ? "key" : "person.badge.key")
                    }
                    .disabled(launch == nil)
                    Button {
                        store.refreshUsage(account.id)
                    } label: {
                        Label("Check", systemImage: "arrow.clockwise")
                    }
                    Spacer()
                }
                Text(LocalizedStringKey(loginHelp))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let s, !s.windows.isEmpty {
                    ForEach(s.windows) { w in UsageBar(window: w) }
                }
                if let err = s?.error { Text(err).font(.caption).foregroundStyle(.orange) }
            }
            ModelsSection(account: store.account(account.id) ?? account)
            Section("Configuration") {
                TextField("Name", text: $name)
                    .onSubmit { store.updateAccount(account.id) { $0.name = name } }
                if let label = account.kind.info.isolation?.label {
                    TextField(label, text: $configDir, prompt: Text("Default folder"))
                        .onSubmit { store.updateAccount(account.id) { $0.configDir = configDir.isEmpty ? nil : configDir } }
                    Text("Optional: a folder of its own keeps this session apart from the CLI you use outside Relevo (another account, other settings). Empty = the usual one.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                TextField("Executable path", text: $binaryPath, prompt: Text(launch?.executable ?? String(localized: "Not found")))
                    .onSubmit { store.updateAccount(account.id) { $0.binaryPath = binaryPath.isEmpty ? nil : binaryPath } }
                if let launch {
                    Text(abbreviateHome(launch.executable))
                        .font(.caption.monospaced())
                        .foregroundStyle(.tertiary)
                        .textSelection(.enabled)
                } else {
                    Text(AgentStartError.binaryNotFound(account.kind).errorDescription ?? "")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
                Button("Save changes") {
                    store.updateAccount(account.id) {
                        $0.name = name.isEmpty ? $0.name : name
                        $0.configDir = configDir.isEmpty ? nil : configDir
                        $0.binaryPath = binaryPath.isEmpty ? nil : binaryPath
                    }
                    store.refreshUsage(account.id)
                }
            }
        }
        .formStyle(.grouped)
        .onAppear {
            name = account.name
            configDir = account.configDir ?? ""
            binaryPath = account.binaryPath ?? ""
            hasKey = account.kind.usesAPIKey && Keychain.get(Keychain.apiKeyName(account.id)) != nil
        }
    }

    private var loginTitle: String {
        store.status[account.id]?.loggedIn == true ? String(localized: "Sign in again") : String(localized: "Sign in")
    }

    private var loginHelp: String { account.kind.info.authHelp }
}

struct GeneralSettings: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        Form {
            Section("Handoff between agents") {
                LimitPlanSetting()
                Picker("Default subscription", selection: Binding(get: { store.settings.defaultAccountId }, set: { v in store.updateSettings { $0.defaultAccountId = v } })) {
                    Text("The one with the most free quota").tag(UUID?.none)
                    ForEach(store.enabledAccounts) { a in Text(a.name).tag(UUID?.some(a.id)) }
                }
            }
            Section("Relevo suggests") {
                Picker(selection: Binding(get: { store.settings.suggestMode }, set: { v in store.updateSettings { $0.suggestMode = v } })) {
                    ForEach(SuggestMode.allCases) { Text($0.label).tag($0) }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Choose the model for the task")
                        Text("While you write, it suggests the subscription, model and reasoning the task needs, using up first the quota that would otherwise be lost. Midway through a thread it only suggests switching if the handoff pays off.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Toggle(isOn: Binding(get: { store.settings.suggestWithAI }, set: { v in store.updateSettings { $0.suggestWithAI = v } })) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Classify the task with AI")
                        Text("Uses the helper model that writes the titles, with a short call after a pause in your typing. If you turn it off, a free local heuristic is used.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .disabled(store.settings.suggestMode == .off)
                HStack {
                    Text("Each model's strength, the effort per task and the keywords: in model-tiers.json.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Customize…") {
                        NSWorkspace.shared.activateFileViewerSelecting([ModelCatalog.exportDefaultsIfNeeded()])
                    }
                    .controlSize(.small)
                }
            }
            Section("Conversation titles") {
                Toggle(isOn: Binding(get: { store.settings.autoTopics }, set: { v in store.updateSettings { $0.autoTopics = v } })) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Use the topic as the title, with AI")
                        Text("A cheap model without reasoning sums up what the thread is about. If the first message doesn't make it clear, it waits for the next one.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Picker("Helper model (titles and suggestions)", selection: Binding(get: { store.settings.topicAccountId }, set: { v in store.updateSettings { $0.topicAccountId = v } })) {
                    Text("Automatic (the cheapest available)").tag(UUID?.none)
                    ForEach(store.enabledAccounts.filter { $0.kind.provider.quickModelName != nil }) { a in
                        Text("\(a.name) · \(a.kind.provider.quickModelName ?? "")").tag(UUID?.some(a.id))
                    }
                }
                .disabled(!store.settings.autoTopics && (store.settings.suggestMode == .off || !store.settings.suggestWithAI))
                if let (acc, provider) = store.topicProvider() {
                    Text("Right now: \(acc.name) · \(provider.quickModelName ?? "")").font(.caption).foregroundStyle(.secondary)
                }
            }
            Section("Agents") {
                Picker("Default permissions", selection: Binding(get: { store.settings.defaultMode }, set: { v in store.updateSettings { $0.defaultMode = v } })) {
                    ForEach(PermissionMode.allCases) { Text($0.label).tag($0) }
                }
                Picker("Refresh limits every", selection: Binding(get: { store.settings.refreshMinutes }, set: { v in store.updateSettings { $0.refreshMinutes = v } })) {
                    ForEach([5, 10, 15, 30, 60], id: \.self) { Text("\($0) min").tag($0) }
                }
            }
            Section("Data") {
                HStack {
                    Text(abbreviateHome(AppStore.supportDirectory.path))
                        .font(.callout.monospaced())
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Show") { NSWorkspace.shared.open(AppStore.supportDirectory) }
                }
                Text("Threads, handoff transcripts and settings are stored only on this Mac. Relevo doesn't store tokens: it uses each official CLI's sessions.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
    }
}

struct NewProjectSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var mode = 0
    @State private var name = ""
    @State private var parent = ""
    @State private var gitInit = true
    @State private var sharedMemory = true
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Add project").font(.title2.weight(.semibold))
            Picker("", selection: $mode) {
                Text("Open existing folder").tag(0)
                Text("Create new project").tag(1)
            }
            .pickerStyle(.segmented)
            .labelsHidden()

            if mode == 0 {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Choose the project folder. The agents will work inside it.")
                        .foregroundStyle(.secondary)
                    Toggle("Set up shared memory (AGENTS.md) if there is none", isOn: $sharedMemory)
                }
            } else {
                Form {
                    TextField("Name", text: $name, prompt: Text("my-project"))
                    HStack {
                        TextField("Location", text: $parent)
                        Button("Choose…") { if let url = pickFolder() { parent = abbreviateHome(url.path) } }
                    }
                    Toggle("Initialize a git repository", isOn: $gitInit)
                    Toggle("Shared memory for all agents (AGENTS.md)", isOn: $sharedMemory)
                }
                .formStyle(.columns)
            }
            if let error {
                Text(error).foregroundStyle(.red).font(.caption)
            }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(mode == 0 ? "Choose folder…" : "Create") { mode == 0 ? openExisting() : create() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(mode == 1 && name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(24)
        .frame(width: 520)
        .onAppear { parent = store.settings.newProjectsParent }
    }

    private func pickFolder() -> URL? {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = String(localized: "Choose")
        return panel.runModal() == .OK ? panel.url : nil
    }

    private func openExisting() {
        guard let url = pickFolder() else { return }
        let project = store.addProject(path: url.path)
        if sharedMemory && !FileManager.default.fileExists(atPath: "\(project.path)/AGENTS.md") {
            store.setupSharedMemory(project)
        }
        store.newThread(in: project)
        dismiss()
    }

    private func create() {
        let clean = name.trimmingCharacters(in: .whitespaces)
        let base = expandTilde(parent.isEmpty ? "~/Projects" : parent)
        let path = (base as NSString).appendingPathComponent(clean)
        do {
            try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
        } catch {
            self.error = error.localizedDescription
            return
        }
        if gitInit {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/git")
            p.arguments = ["init", "-q"]
            p.currentDirectoryURL = URL(fileURLWithPath: path)
            try? p.run()
            p.waitUntilExit()
        }
        store.updateSettings { $0.newProjectsParent = parent }
        let project = store.addProject(path: path, name: clean)
        if sharedMemory { store.setupSharedMemory(project) }
        store.newThread(in: project)
        dismiss()
    }
}

/// Settings › General: what threads do by default when their agent runs out of quota.
private struct LimitPlanSetting: View {
    @Environment(AppStore.self) private var store
    @State private var editing = false

    var body: some View {
        let plan = store.settings.defaultLimitPlan
        VStack(alignment: .leading, spacing: 6) {
            Picker(selection: Binding(get: { plan.mode }, set: { mode in
                if mode == .chain && plan.targets.isEmpty { editing = true; return }
                save(LimitPlan(mode: mode, targets: plan.targets))
            })) {
                ForEach(LimitPlan.Mode.allCases) { Text($0.label).tag($0) }
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text("If the quota runs out")
                    Text("What a thread does when its agent runs out of quota, unless the thread has its own setting (in its model menu). When handing over, it passes the request on with all the context; when waiting, the same agent picks up where it left off once the quota resets.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            if plan.mode == .chain {
                HStack {
                    Text(plan.summary(store)).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    Spacer()
                    Button("Edit order…") { editing = true }
                }
            }
        }
        .sheet(isPresented: $editing) {
            LimitPlanEditor(title: String(localized: "If quota runs out (default)"), plan: LimitPlan(mode: .chain, targets: plan.targets)) { save($0) }
        }
    }

    private func save(_ plan: LimitPlan) {
        store.updateSettings {
            $0.limitPlan = plan
            $0.autoRelay = plan.mode == .mostQuota || plan.mode == .chain
        }
    }
}

/// Settings › Subscriptions › a subscription: which of its models appear in the thread's model menu.
private struct ModelsSection: View {
    @Environment(AppStore.self) private var store
    let account: Account

    var body: some View {
        let all = store.modelsFor(account)
        let new = store.newModelIds[account.id] ?? []
        Section {
            if all.isEmpty {
                Text("This subscription hasn't provided its list of models yet.").foregroundStyle(.secondary)
            }
            ForEach(all) { model in
                Toggle(isOn: Binding(get: { !store.isModelHidden(account, model.id) },
                                     set: { store.setModel(model.id, hidden: !$0, in: account) })) {
                    HStack(spacing: 6) {
                        Text(model.name)
                        if new.contains(model.id) {
                            Text("New")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6).padding(.vertical, 1)
                                .background(Color.accentColor.opacity(0.15), in: .capsule)
                        }
                        if let detail = model.detail, !detail.isEmpty {
                            Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                }
                .toggleStyle(.checkbox)
                .disabled(!store.isModelHidden(account, model.id) && store.visibleModels(for: account).count <= 1)
            }
            HStack {
                Text(checkedText).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("Refresh list") { store.refreshUsage(account.id) }
            }
            Text("The ones you uncheck don't appear in the thread's model menu (Mac and iPhone), or in handoffs, comparisons or suggestions. Threads that already use one keep it. The list is requested from the provider every time Relevo starts and at every quota check.")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        } header: {
            Text("Models")
        }
    }

    private var checkedText: String {
        guard let date = store.modelsCheckedAt[account.id] else { return String(localized: "Not checked yet in this session") }
        return String(localized: "Provider's list checked \(date.formatted(.relative(presentation: .named)))")
    }
}
