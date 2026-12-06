import SwiftUI
import PhotosUI
import RelevoProtocol

/// One card: the message field and, under it, a row with subscription/model (its quota as a ring around the
/// badge), reasoning, permissions, stop and send — every control a 44-pt target.
struct ComposerBar: View {
    @Bindable var viewModel: ThreadViewModel
    @FocusState private var focused: Bool
    @State private var confirmStop = false
    @State private var picked: [PhotosPickerItem] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !viewModel.attachments.isEmpty { AttachmentStrip(viewModel: viewModel) }
            // A tall field, and its margins focus it too: easy to hit with a thumb.
            TextField(placeholder, text: $viewModel.draft, axis: .vertical)
                .lineLimit(1...6)
                .focused($focused)
                .submitLabel(.send)
                .padding(.horizontal, 16)
                .padding(.top, 16)
                .padding(.bottom, 10)
                .frame(maxWidth: .infinity, minHeight: 56, alignment: .topLeading)
                .background { Color.clear.contentShape(.rect).onTapGesture { focused = true } }
                .onChange(of: viewModel.focusRequest) { focused = true }
            HStack(spacing: 0) {
                ModelButton(viewModel: viewModel)
                // These menus only take values: an agent streaming output redraws the bar several times a second,
                // and a menu whose content is rebuilt closes under your finger.
                if !viewModel.efforts.isEmpty {
                    EffortMenu(viewModel: viewModel, efforts: viewModel.efforts, selected: viewModel.runtime?.selectedEffort,
                               defaultEffort: viewModel.selectedModel?.defaultEffort, title: viewModel.effortTitle)
                        .equatable()
                }
                ModeMenu(viewModel: viewModel, current: viewModel.runtime?.mode ?? .ask)
                    .equatable()
                if viewModel.canAttach { photoButton }
                // The free space between the controls also focuses the field.
                Color.clear
                    .frame(minWidth: 4, maxWidth: .infinity)
                    .frame(height: 44)
                    .contentShape(.rect)
                    .onTapGesture { focused = true }
                    .layoutPriority(-1)
                if viewModel.isRunning { stopButton }
                sendButton
            }
            .padding(.horizontal, 6)
            .padding(.bottom, 4)
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 26))
    }

    /// Images from Photos, for the agent: each one goes to the host as soon as it's picked.
    private var photoButton: some View {
        PhotosPicker(selection: $picked, maxSelectionCount: 6, matching: .images) {
            Image(systemName: "photo.badge.plus")
                .font(.system(size: 17))
                .foregroundStyle(.secondary)
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(!viewModel.isConnected)
        .accessibilityLabel("Attach images")
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            Task {
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self) { viewModel.attach(data) }
                }
            }
        }
    }

    private var placeholder: String {
        if viewModel.isRunning { return String(localized: "Next message (sent when it finishes)") }
        return viewModel.items.isEmpty ? String(localized: "Ask for a change or ask a question") : String(localized: "Reply or ask for something else")
    }

    // Stop has its own place: the send button never turns into it, so a second tap after sending
    // can't interrupt the agent by accident. Stopping also asks first.
    private var stopButton: some View {
        Button("Stop", systemImage: "stop.fill") { confirmStop = true }
            .labelStyle(.iconOnly)
            .buttonStyle(RoundIconButtonStyle(fill: Color.red.opacity(0.15), foreground: .red, iconSize: 13))
            .disabled(!viewModel.isConnected)
            .confirmationDialog("Stop the agent?", isPresented: $confirmStop, titleVisibility: .visible) {
                Button("Stop", role: .destructive, action: viewModel.stop)
            } message: {
                Text("It interrupts whatever it's doing right now. Queued messages stay paused.")
            }
    }

    @ViewBuilder
    private var sendButton: some View {
        if viewModel.isRunning {
            // Tap: queue it. Hold: send it now, interrupting the agent to redirect it.
            Menu {
                Button("Send now (without waiting for it to finish)", systemImage: "bolt.fill", action: viewModel.sendNow)
                Button("Add to the queue", systemImage: "text.append", action: viewModel.send)
            } label: {
                Label("Add to the queue", systemImage: "text.append").labelStyle(.iconOnly)
            } primaryAction: {
                viewModel.send()
            }
            .menuStyle(.button)
            .buttonStyle(RoundIconButtonStyle(fill: .accentColor))
            .disabled(!viewModel.canSend)
            .accessibilityHint("It will be sent when the turn ends. Touch and hold to send it now.")
        } else {
            Button("Send", systemImage: "arrow.up", action: viewModel.send)
                .labelStyle(.iconOnly)
                .buttonStyle(RoundIconButtonStyle(fill: .accentColor))
                .disabled(!viewModel.canSend)
        }
    }
}

/// The images attached to the next message: a spinner while they upload, × to take one out.
private struct AttachmentStrip: View {
    let viewModel: ThreadViewModel

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(viewModel.attachments) { a in
                    ZStack(alignment: .topTrailing) {
                        Group {
                            if let image = a.thumbnail {
                                Image(decorative: image, scale: 1).resizable().scaledToFill()
                            } else {
                                Color.secondary.opacity(0.15)
                            }
                        }
                        .frame(width: 60, height: 60)
                        .clipShape(.rect(cornerRadius: 10))
                        .overlay {
                            if a.failed {
                                RoundedRectangle(cornerRadius: 10).fill(.black.opacity(0.45))
                                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.yellow)
                            } else if a.path == nil {
                                RoundedRectangle(cornerRadius: 10).fill(.black.opacity(0.35))
                                ProgressView().tint(.white)
                            }
                        }
                        Button("Remove", systemImage: "xmark.circle.fill") { viewModel.removeAttachment(a.id) }
                            .labelStyle(.iconOnly)
                            .font(.system(size: 20))
                            .symbolRenderingMode(.palette)
                            .foregroundStyle(.white, .black.opacity(0.6))
                            .frame(width: 32, height: 32)
                            .contentShape(.rect)
                            .offset(x: 10, y: -10)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(a.failed ? "Image not uploaded" : a.path == nil ? "Uploading image" : "Attached image")
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.trailing, 8)
        }
    }
}

/// A filled 34-pt circle inside a 44-pt target; greyed out (but still a circle) when disabled.
private struct RoundIconButtonStyle: ButtonStyle {
    var fill: Color
    var foreground: Color = .white
    var iconSize: CGFloat = 15
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: iconSize, weight: .bold))
            .foregroundStyle(isEnabled ? foreground : Color.secondary)
            .frame(width: 34, height: 34)
            .background(isEnabled ? fill : Color.secondary.opacity(0.16), in: .circle)
            .opacity(configuration.isPressed ? 0.6 : 1)
            .frame(width: 44, height: 44)
            .contentShape(.circle)
            .animation(.snappy, value: isEnabled)
    }
}

/// Subscription and model, with what's left of its quota: one control instead of a picker plus a ring.
/// It opens a sheet (not a menu): it stays open while the agent works and the screen keeps updating.
private struct ModelButton: View {
    let viewModel: ThreadViewModel
    @State private var showing = false

    var body: some View {
        Button {
            showing = true
        } label: {
            HStack(spacing: 8) {
                QuotaBadge(account: viewModel.selectedAccount, window: viewModel.tightestWindow)
                VStack(alignment: .leading, spacing: 0) {
                    Text(viewModel.selectedAccount?.shortModelName(viewModel.runtime?.selectedModel) ?? String(localized: "Choose a model"))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.primary)
                    Text(caption)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(captionColor)
                }
                .lineLimit(1)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.leading, 4)
            .padding(.trailing, 6)
            .frame(height: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Subscription and model: \(viewModel.subtitle). \(caption)")
        .sheet(isPresented: $showing) {
            ModelPickerSheet(viewModel: viewModel)
                .presentationDetents([.medium, .large])
        }
    }

    /// "66% · Week": what's left of the window that runs out first.
    private var caption: String {
        if let w = viewModel.tightestWindow { return String(localized: "\(Int(max(0, 100 - w.percent).rounded()))% · \(w.label)") }
        return viewModel.usageNote ?? viewModel.selectedAccount?.name ?? ""
    }

    private var captionColor: Color {
        guard let w = viewModel.tightestWindow, w.percent >= 70 else { return .secondary }
        return w.tint
    }
}

/// Every subscription and its models, the quota left and what to do when it runs out.
private struct ModelPickerSheet: View {
    let viewModel: ThreadViewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if !viewModel.usage.isEmpty {
                    Section(viewModel.selectedAccount.map { String(localized: "\($0.name) quota") } ?? String(localized: "Quota")) {
                        ForEach(viewModel.usage) { w in
                            LabeledContent(w.label) {
                                Text(String(localized: "\(Int(max(0, 100 - w.percent).rounded()))% left")
                                     + (ResetFormatter.string(w.resetsAt).map { String(localized: " · resets \($0)") } ?? ""))
                            }
                            .font(.footnote)
                        }
                    }
                } else if let note = viewModel.usageNote {
                    Section("Quota") { Text(note).font(.footnote) }
                }
                if viewModel.runtime?.defaultLimitPlan != nil {   // older Macs don't support it
                    Section {
                        NavigationLink {
                            LimitPlanPage(viewModel: viewModel)
                        } label: {
                            LabeledContent("If the quota runs out") {
                                Text((viewModel.runtime?.limitPlan ?? viewModel.runtime?.defaultLimitPlan)?.summary ?? "")
                                    .lineLimit(2)
                            }
                        }
                    }
                }
                if viewModel.canRenewNow {
                    let waiting = viewModel.runtime?.renewWanted == true
                    Section {
                        Button(waiting ? "Renewal pending: cancel" : "Renew the session now") {
                            viewModel.renewNow(!waiting)
                            dismiss()
                        }
                    } footer: {
                        Text(waiting
                             ? "It will be renewed when the agent finishes its turn."
                             : "The agent writes its handoff note and continues in a new session with the note, a summary and the trace. If it's working, this happens when its turn ends.")
                    }
                }
                if viewModel.canStartClean {
                    let waiting = viewModel.runtime?.cleanWanted == true
                    Section {
                        Button(waiting ? "Clean session pending: cancel" : "Start a new session") {
                            viewModel.startClean(!waiting)
                            dismiss()
                        }
                    } footer: {
                        Text(waiting
                             ? "It starts a clean session when the agent finishes its turn."
                             : "A clean session, with nothing handed over: no handoff note, summary or trace, so it costs no tokens. What was said stays here for you. In a team, the agent gets the team's memory and its task.")
                    }
                }
                ForEach(viewModel.accounts) { account in
                    Section {
                        ForEach(account.models.filter { $0.hidden != true }) { model in
                            Button {
                                viewModel.select(account, model: model)
                                dismiss()
                            } label: {
                                HStack {
                                    Text(model.name).foregroundStyle(.primary)
                                    Spacer()
                                    if account.id == viewModel.selectedAccount?.id && model.id == viewModel.selectedModel?.id {
                                        Image(systemName: "checkmark").foregroundStyle(.tint)
                                    }
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                        }
                    } header: {
                        HStack(spacing: 6) {
                            ProviderBadge(account: account, size: 16)
                            Text(sectionTitle(account)).textCase(nil)
                        }
                    }
                }
            }
            .navigationTitle("Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }

    private func sectionTitle(_ account: RemoteAccount) -> String {
        let who = account.status?.email ?? account.agentName
        return [account.name, who, account.availabilityNote].compactMap { $0 }.joined(separator: " · ")
    }
}

/// "If the quota runs out": the host's default, the subscription with most quota, one subscription·model,
/// waiting here for the quota (or balance) to come back, or asking. Lists of several are edited on the computer.
private struct LimitPlanPage: View {
    let viewModel: ThreadViewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let own = viewModel.runtime?.limitPlan
        List {
            Section {
                pick(String(localized: "As on the host (\(viewModel.runtime?.defaultLimitPlan?.summary ?? ""))"), own == nil) { viewModel.setLimitPlan(nil) }
                pick(String(localized: "Wait here: continue with this same model when there is quota or balance again"), own?.mode == "wait") {
                    viewModel.setLimitPlan(RemoteLimitPlan(mode: "wait"))
                }
                if viewModel.runtime?.canWait == true {   // Relevo hosts
                    pick(String(localized: "Automatic: the best model with quota, and back to this one when it recovers"), own?.mode == "smart") {
                        viewModel.setLimitPlan(RemoteLimitPlan(mode: "smart"))
                    }
                }
                pick(String(localized: "Move to the subscription with the most quota"), own?.mode == "mostQuota") { viewModel.setLimitPlan(RemoteLimitPlan(mode: "mostQuota")) }
                pick(String(localized: "Tell me and let me decide"), own?.mode == "ask") { viewModel.setLimitPlan(RemoteLimitPlan(mode: "ask")) }
                if let own, own.mode == "chain", own.targets.count > 1 {
                    pick(String(localized: "In order: \(own.summary ?? "")"), true) {}
                }
            }
            ForEach(viewModel.accounts) { account in
                Section("Switch to \(account.name)") {
                    ForEach(account.models.filter { $0.hidden != true }) { model in
                        let target = RemoteCandidate(accountId: account.id, model: model.id)
                        pick(model.name, own?.mode == "chain" && own?.targets == [target]) {
                            viewModel.setLimitPlan(RemoteLimitPlan(mode: "chain", targets: [target]))
                        }
                    }
                }
            }
        }
        .navigationTitle("If the quota runs out")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func pick(_ title: String, _ selected: Bool, _ action: @escaping () -> Void) -> some View {
        Button {
            action()
            dismiss()
        } label: {
            HStack {
                Text(title).foregroundStyle(.primary)
                Spacer()
                if selected { Image(systemName: "checkmark").foregroundStyle(.tint) }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}

private struct QuotaBadge: View {
    let account: RemoteAccount?
    let window: RemoteWindow?

    var body: some View {
        let remaining = window.map { max(0, 100 - $0.percent) / 100 }
        ZStack {
            Circle().stroke(.quaternary, lineWidth: 3)
            if let remaining, let window {
                Circle()
                    .trim(from: 0, to: max(0.02, min(1, remaining)))
                    .stroke(window.tint, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            ProviderBadge(account: account, size: 20)
        }
        .frame(width: 32, height: 32)
        .animation(.snappy, value: remaining)
    }
}

/// Takes values, not the view model's live state: redrawn only when one of them changes (see ComposerBar).
private struct EffortMenu: View, Equatable {
    let viewModel: ThreadViewModel
    let efforts: [String]
    let selected: String?
    let defaultEffort: String?
    let title: String

    nonisolated static func == (a: EffortMenu, b: EffortMenu) -> Bool {
        a.efforts == b.efforts && a.selected == b.selected && a.defaultEffort == b.defaultEffort && a.title == b.title
    }

    var body: some View {
        Menu {
            Section("Reasoning level") {
                Button {
                    viewModel.setEffort(nil)
                } label: {
                    let text = String(localized: "Default") + (defaultEffort.map { " (\(EffortLabel.name($0)))" } ?? "")
                    if selected == nil { Label(text, systemImage: "checkmark") } else { Text(text) }
                }
                ForEach(efforts, id: \.self) { effort in
                    Button {
                        viewModel.setEffort(effort)
                    } label: {
                        if selected == effort {
                            Label(EffortLabel.name(effort), systemImage: "checkmark")
                        } else {
                            Text(EffortLabel.name(effort))
                        }
                    }
                }
            }
        } label: {
            Image(systemName: "brain")
                .font(.system(size: 17))
                .foregroundStyle(selected == nil ? .secondary : .primary)
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .accessibilityLabel("Reasoning level: \(title)")
    }
}

private struct ModeMenu: View, Equatable {
    let viewModel: ThreadViewModel
    let current: RemoteMode

    nonisolated static func == (a: ModeMenu, b: ModeMenu) -> Bool { a.current == b.current }

    var body: some View {
        Menu {
            ForEach(RemoteMode.allCases) { mode in
                Button {
                    viewModel.setMode(mode)
                } label: {
                    Label {
                        Text(mode.label)
                        Text(mode.help)
                    } icon: {
                        Image(systemName: mode == current ? "checkmark" : mode.symbol)
                    }
                }
            }
        } label: {
            Image(systemName: current.symbol)
                .font(.system(size: 17))
                .foregroundStyle(current == .full ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .accessibilityLabel("Permissions: \(current.label)")
    }
}
