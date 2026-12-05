import SwiftUI

struct ComposerView: View {
    @Environment(AppStore.self) private var store
    @Bindable var thread: ThreadModel
    let runtime: ThreadRuntime
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ZStack(alignment: .topLeading) {
                // Invisible mirror text sizes the editor to its content.
                Text(thread.draft.isEmpty ? " " : thread.draft + " ")
                    .font(.body)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .opacity(0)
                    .accessibilityHidden(true)
                if thread.draft.isEmpty {
                    Text(placeholder)
                        .foregroundStyle(.tertiary)
                        .padding(.leading, 5)
                        .padding(.top, 0)
                        .allowsHitTesting(false)
                }
                TextEditor(text: $thread.draft)
                    .font(.body)
                    .scrollContentBackground(.hidden)
                    .scrollIndicators(.never)
                    .focused($focused)
                    .onKeyPress(.return, phases: .down) { press in
                        if press.modifiers.contains(.shift) || press.modifiers.contains(.option) { return .ignored }
                        if press.modifiers.contains(.command) { submitNow() } else { submit() }
                        return .handled
                    }
            }
            .frame(minHeight: 38, maxHeight: 220)
            .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 6) {
                ModelPicker(thread: thread)
                EffortPicker(thread: thread, runtime: runtime)
                ModePicker(thread: thread, runtime: runtime)
                Spacer(minLength: 4)
                UsageHint(accountId: thread.selectedAccountId)
                if runtime.isRunning && canSend {
                    Button(action: submitNow) {
                        Image(systemName: "bolt.fill")
                            .font(.system(size: 12, weight: .bold))
                            .frame(width: 28, height: 28)
                            .background(Color.orange, in: Circle())
                            .foregroundStyle(.white)
                    }
                    .buttonStyle(.plain)
                    .help("Send now: interrupts the agent and sends it this right away, without losing the context (⌘↩)")
                    // While the agent works, sending queues the message for when the turn ends.
                    Button(action: submit) {
                        Image(systemName: "text.append")
                            .font(.system(size: 12, weight: .bold))
                            .frame(width: 28, height: 28)
                            .background(Color.primary, in: Circle())
                            .foregroundStyle(Theme.canvas)
                    }
                    .buttonStyle(.plain)
                    .help("Add to the queue: it's sent when the turn ends (↩︎)")
                }
                if runtime.isRunning {
                    Button {
                        runtime.stop()
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 11, weight: .bold))
                            .frame(width: 28, height: 28)
                            .background(Color.primary, in: Circle())
                            .foregroundStyle(Theme.canvas)
                    }
                    .buttonStyle(.plain)
                    .help("Stop (⌘.)")
                } else {
                    Button(action: submit) {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 13, weight: .bold))
                            .frame(width: 28, height: 28)
                            .background(canSend ? Color.primary : Color.primary.opacity(0.15), in: Circle())
                            .foregroundStyle(Theme.canvas)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .help("Send (↩︎) · new line with ⇧↩︎")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(Theme.canvas, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(focused ? Color.primary.opacity(0.18) : Theme.hairline))
        .shadow(color: .black.opacity(0.06), radius: 14, y: 4)
        .onAppear { focused = true }
        .onChange(of: thread.draft) { runtime.suggester.draftChanged() }
        .onChange(of: selection) { runtime.suggester.selectionChanged() }
    }

    private var selection: [String] {
        [thread.selectedAccountId?.uuidString ?? "", thread.selectedModel ?? "", thread.selectedEffort ?? ""]
    }

    private var placeholder: String {
        if runtime.isRunning { return String(localized: "Write the next message: it's sent when the turn ends…") }
        return thread.items.isEmpty ? String(localized: "Ask for a change, ask a question or start a project…") : String(localized: "Reply or ask for something else…")
    }

    private var canSend: Bool {
        !thread.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func submitNow() {
        guard canSend else { return }
        let text = thread.draft
        thread.draft = ""
        runtime.composerSends += 1
        runtime.sendNow(text)
    }

    private func submit() {
        guard canSend else { return }
        let text = thread.draft
        thread.draft = ""
        runtime.composerSends += 1
        runtime.send(text)
    }
}

struct ModelPicker: View {
    @Environment(AppStore.self) private var store
    @Bindable var thread: ThreadModel
    @State private var editingLimitPlan = false

    var body: some View {
        let account = store.account(thread.selectedAccountId) ?? store.preferredAccount()
        Menu {
            ForEach(store.enabledAccounts) { acc in
                Section(sectionTitle(acc)) {
                    ForEach(store.visibleModels(for: acc)) { model in
                        Button {
                            thread.selectedAccountId = acc.id
                            thread.selectedModel = model.id
                            if let e = thread.selectedEffort, !(store.efforts(for: acc, model: model.id)?.contains(e) ?? false) {
                                thread.selectedEffort = nil
                            }
                            store.updateAccount(acc.id) { $0.lastModel = model.id }
                            store.save(thread)
                        } label: {
                            if acc.id == account?.id && model.id == currentModel(account) {
                                Label(model.name, systemImage: "checkmark")
                            } else {
                                Text(model.name)
                            }
                        }
                    }
                }
            }
            Divider()
            LimitPlanMenu(thread: thread, editing: $editingLimitPlan)
            Divider()
            SettingsLink { Text("Manage subscriptions…") }
        } label: {
            HStack(spacing: 6) {
                if let account {
                    ProviderBadge(kind: account.kind, size: 15)
                    Text(account.name)
                        .fontWeight(.medium)
                    Text(store.modelName(account, currentModel(account)))
                        .foregroundStyle(.secondary)
                } else {
                    Text("Choose a subscription")
                }
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .font(.callout)
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Theme.subtleFill, in: Capsule())
            .contentShape(Capsule())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .help(switchHelp(account))
        .sheet(isPresented: $editingLimitPlan) {
            LimitPlanEditor(title: String(localized: "If this thread runs out of quota"),
                            plan: thread.limitPlan ?? LimitPlan(mode: .chain, targets: store.settings.defaultLimitPlan.targets)) { plan in
                thread.limitPlan = plan
                store.save(thread)
            }
        }
    }

    private func currentModel(_ account: Account?) -> String {
        guard let account else { return "" }
        return thread.selectedModel ?? store.defaultModel(for: account)
    }

    private func sectionTitle(_ acc: Account) -> String {
        var title = acc.name
        if let email = store.status[acc.id]?.email { title += " · \(email)" } else { title += " · \(acc.kind.agentName)" }
        if let s = store.status[acc.id] {
            if s.noPlan == true { title += " · " + String(localized: "plan without access") }
            else if s.isExhausted { title += " · " + String(localized: "exhausted") }
            else if !s.windows.isEmpty { title += " · " + String(localized: "\(Int(s.maxPercent.rounded()))% used") }
            if s.loggedIn == false { title += " · " + String(localized: "not signed in") }
        }
        return title
    }

    private func switchHelp(_ account: Account?) -> String {
        guard let current = thread.segments.last, let account, current.accountId != account.id else {
            return String(localized: "Provider and model")
        }
        return String(localized: "When you send, Relevo will hand the thread's context over to \(account.name)")
    }
}

struct EffortPicker: View {
    @Environment(AppStore.self) private var store
    @Bindable var thread: ThreadModel
    let runtime: ThreadRuntime

    var body: some View {
        if let account = store.account(thread.selectedAccountId) ?? store.preferredAccount() {
            let model = thread.selectedModel ?? store.defaultModel(for: account)
            if let efforts = store.efforts(for: account, model: model), !efforts.isEmpty {
                let fallback = store.modelOption(account, model)?.defaultEffort
                Menu {
                    Section("Reasoning level") {
                        Button {
                            runtime.setEffort(nil)
                        } label: {
                            let text = fallback.map { String(localized: "Default (\(EffortLabel.name($0)))") } ?? String(localized: "Default")
                            if thread.selectedEffort == nil { Label(text, systemImage: "checkmark") } else { Text(text) }
                        }
                        ForEach(efforts, id: \.self) { effort in
                            Button {
                                runtime.setEffort(effort)
                            } label: {
                                if thread.selectedEffort == effort { Label(EffortLabel.name(effort), systemImage: "checkmark") } else { Text(EffortLabel.name(effort)) }
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "brain")
                        Text(thread.selectedEffort.map(EffortLabel.name) ?? fallback.map(EffortLabel.name) ?? "Auto")
                    }
                    .font(.callout)
                    .foregroundStyle(thread.selectedEffort == nil ? Color.secondary : Color.primary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .contentShape(Capsule())
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("Reasoning level: how much the model “thinks” before answering (higher = better at hard tasks, slower and uses more quota)")
            }
        }
    }
}

struct ModePicker: View {
    @Bindable var thread: ThreadModel
    let runtime: ThreadRuntime

    var body: some View {
        Menu {
            ForEach(PermissionMode.allCases) { mode in
                Button {
                    runtime.setMode(mode)
                } label: {
                    if mode == thread.mode {
                        Label(mode.label, systemImage: "checkmark")
                    } else {
                        Label(mode.label, systemImage: mode.symbol)
                    }
                }
                .help(mode.help)
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: thread.mode.symbol)
                Text(thread.mode.label)
            }
            .font(.callout)
            .foregroundStyle(thread.mode == .full ? Color.orange : Color.secondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .contentShape(Capsule())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .help(thread.mode.help)
    }
}

struct UsageHint: View {
    @Environment(AppStore.self) private var store
    let accountId: UUID?

    var body: some View {
        if let id = accountId, let s = store.status[id], !s.windows.isEmpty {
            HStack(spacing: 8) {
                ForEach(s.windows.prefix(2)) { w in
                    HStack(spacing: 3) {
                        Circle().fill(Theme.usageColor(w.percent)).frame(width: 5, height: 5)
                        Text("\(w.label) \(Int(w.percent.rounded()))%")
                    }
                }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
            .help(s.windows.map { w in
                "\(w.label): \(Int(w.percent.rounded()))%" + (Formatters.reset(w.resetsAt).map { " · " + String(localized: "resets \($0)") } ?? "")
            }.joined(separator: "\n"))
        }
    }
}
