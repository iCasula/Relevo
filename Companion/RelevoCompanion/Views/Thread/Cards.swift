import SwiftUI
import RelevoProtocol

/// The agent hit a limit (or its plan has no access): continue with another subscription in one tap.
/// In the limit card: the relay about to happen (with a countdown to stop it) or the wait for the reset.
private struct LimitPlanStatus: View {
    let viewModel: ThreadViewModel

    var body: some View {
        if let pending = viewModel.runtime?.pendingRelay, let target = viewModel.account(pending.accountId) {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let seconds = max(0, Int(pending.at.timeIntervalSince(context.date).rounded(.up)))
                VStack(alignment: .leading, spacing: 8) {
                    Label("Switching to \(target.name) · \(target.shortModelName(pending.model)) in \(seconds) s, with all the context",
                          systemImage: "arrow.triangle.2.circlepath")
                        .font(.footnote)
                    HStack {
                        Button("Now") { viewModel.limitAction(.relayNow) }
                            .buttonStyle(.glassProminent)
                        Button("Don't hand over") { viewModel.limitAction(.cancelRelay) }
                            .buttonStyle(.glass)
                    }
                    .font(.footnote)
                }
            }
        } else if let at = viewModel.runtime?.resumeAt {
            VStack(alignment: .leading, spacing: 8) {
                Label(viewModel.runtime?.resumeUnknown == true
                      ? String(localized: "Waiting for quota or balance to come back: it will continue with this same model, where it left off")
                      : String(localized: "It will continue \(ResetFormatter.string(at) ?? String(localized: "when the quota resets")) with the same agent, where it left off"),
                      systemImage: "clock")
                    .font(.footnote)
                HStack {
                    Button("Resume now") { viewModel.limitAction(.resumeNow) }
                        .buttonStyle(.glass)
                    Button("Don't wait") { viewModel.limitAction(.cancelResume) }
                        .buttonStyle(.glass)
                }
                .font(.footnote)
            }
        } else if viewModel.runtime?.canWait == true, viewModel.runtime?.limit?.isNoPlan != true {
            // Stay on this model: the host waits for its quota (or balance) and carries on there.
            Button("Wait here and continue with this model", systemImage: "clock") { viewModel.limitAction(.wait) }
                .buttonStyle(.glass)
                .font(.footnote)
                .disabled(!viewModel.isConnected)
        }
    }
}

struct LimitCard: View {
    let limit: RemoteLimit
    let viewModel: ThreadViewModel

    var body: some View {
        let account = viewModel.account(limit.accountId)
        let candidates = viewModel.runtime?.relayCandidates ?? []
        VStack(alignment: .leading, spacing: 10) {
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title(account?.name))
                        .font(.subheadline.weight(.semibold))
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: limit.isNoPlan ? "creditcard.trianglebadge.exclamationmark" : "hourglass")
                    .foregroundStyle(.orange)
            }
            LimitPlanStatus(viewModel: viewModel)
            if candidates.isEmpty {
                Text("No other subscription has quota available right now.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        ForEach(candidates, id: \.self) { candidate in
                            if let target = viewModel.account(candidate.accountId) {
                                Button {
                                    viewModel.relay(to: candidate)
                                } label: {
                                    HStack(spacing: 6) {
                                        ProviderBadge(account: target, size: 16)
                                        Text("\(target.name) · \(target.modelName(candidate.model))")
                                    }
                                    .font(.footnote)
                                }
                                .buttonStyle(.glass)
                            }
                        }
                    }
                }
                .scrollIndicators(.hidden)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular.tint(.orange.opacity(0.15)), in: .rect(cornerRadius: 22))
    }

    private func title(_ name: String?) -> String {
        if limit.isNoPlan { return String(localized: "Your plan for \(name ?? String(localized: "this provider")) doesn't include this service") }
        if limit.isCapacity { return String(localized: "\(name ?? String(localized: "The provider")) isn't available right now") }
        return String(localized: "Limit reached on \(name ?? String(localized: "this subscription"))")
    }

    private var detail: String {
        if let reset = ResetFormatter.string(limit.resetsAt), !limit.isNoPlan, !limit.isCapacity {
            return String(localized: "Resets \(reset). Continue with another agent without losing the context:")
        }
        return String(localized: "Continue with another agent without losing the context:")
    }
}

/// Messages waiting for the agent to finish its turn (queued on the Mac).
struct QueueCard: View {
    let viewModel: ThreadViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label(viewModel.queuePaused ? "Queue paused" : "Queued", systemImage: viewModel.queuePaused ? "pause.circle.fill" : "text.append")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(viewModel.queuePaused ? .orange : .secondary)
                Spacer()
                if viewModel.queuePaused {
                    Button("Resume", action: viewModel.resumeQueue)
                        .buttonStyle(.glassProminent)
                        .controlSize(.small)
                        .disabled(viewModel.isRunning)
                }
            }
            ForEach(Array(viewModel.queued.enumerated()), id: \.element.id) { index, message in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("\(index + 1)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.tertiary)
                    Text(message.text)
                        .font(.subheadline)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if viewModel.canEdit(message) {
                        Button("Edit", systemImage: "pencil") { viewModel.edit(message) }
                            .labelStyle(.iconOnly)
                            .buttonStyle(.plain)
                            .foregroundStyle(.secondary)
                            .accessibilityHint("Rewrite it before it's sent; it keeps its place in the queue")
                    }
                    Button("Send now", systemImage: "bolt.fill") { viewModel.sendQueuedNow(message) }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.plain)
                        .foregroundStyle(.orange)
                        .accessibilityHint("Interrupts the agent and sends it this message now")
                    Button("Remove from the queue", systemImage: "xmark.circle.fill") { viewModel.dequeue(message) }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.plain)
                        .foregroundStyle(.tertiary)
                }
            }
            if viewModel.queuePaused {
                Text("The last turn didn't end well (error, limit or stopped). Resume whenever you want.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Text("They go out one by one as each turn ends. ⚡ sends one now, interrupting the agent.")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(14)
        .glassEffect(.regular, in: .rect(cornerRadius: 22))
    }
}

/// «Relevo suggests»: subscription, model and reasoning level for what you're writing.
struct SuggestionCard: View {
    let suggestion: RemoteSuggestion
    let viewModel: ThreadViewModel

    var body: some View {
        let account = viewModel.account(suggestion.accountId)
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Image(systemName: "wand.and.stars")
                        .foregroundStyle(.tint)
                    Text(suggestion.autoApplied ? "Relevo chose" : "Suggested")
                        .foregroundStyle(.secondary)
                    ProviderBadge(account: account, size: 16)
                    Text(headline(account))
                        .fontWeight(.semibold)
                        .lineLimit(1)
                }
                .font(.footnote)
                Text(suggestion.reasons.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
            }
            Spacer(minLength: 0)
            VStack(spacing: 6) {
                if suggestion.autoApplied {
                    Button("Undo") { viewModel.suggestion(.undo) }
                        .buttonStyle(.glass)
                } else {
                    Button("Use") { viewModel.suggestion(.accept) }
                        .buttonStyle(.glassProminent)
                }
                Menu {
                    Button("Hide until the next message", systemImage: "eye.slash") { viewModel.suggestion(.dismiss) }
                    if viewModel.canTurnOffSuggestions {
                        Button("Turn off suggestions", systemImage: "wand.and.stars.inverse") { viewModel.turnOffSuggestions() }
                    }
                } label: {
                    Label("Hide", systemImage: "xmark")
                        .labelStyle(.iconOnly)
                        .frame(minWidth: 28, minHeight: 24)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
            }
            .controlSize(.small)
        }
        .padding(14)
        .glassEffect(.regular.tint(.accentColor.opacity(0.12)), in: .rect(cornerRadius: 22))
        .accessibilityElement(children: .contain)
    }

    private func headline(_ account: RemoteAccount?) -> String {
        var parts = [account?.name ?? "", account?.modelName(suggestion.model) ?? suggestion.model]
        if let effort = suggestion.effort { parts.append(EffortLabel.name(effort)) }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}
