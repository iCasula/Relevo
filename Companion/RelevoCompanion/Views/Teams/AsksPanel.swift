import SwiftUI
import RelevoProtocol

/// The orchestrator's requests to you (P1, P2…), pinned under the team strip of its chat so they don't get lost
/// among its messages: each one stays until you answer it, mark it done or drop it, or the orchestrator withdraws it.
struct AsksPanel: View {
    let viewModel: ThreadViewModel
    @State private var folded = false
    @State private var open: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { folded.toggle() } label: {
                HStack(spacing: 6) {
                    Label("Te pide · \(viewModel.asks.count)", systemImage: "pin.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.orange)
                    Spacer()
                    Image(systemName: folded ? "chevron.down" : "chevron.up")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                .frame(minHeight: 28)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint(folded ? "Muestra las peticiones" : "Oculta las peticiones")
            if !folded {
                ScrollView {
                    VStack(spacing: 6) {
                        ForEach(viewModel.asks) { row($0) }
                    }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: 260)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(.bar)
    }

    private func row(_ ask: RemoteTeamAsk) -> some View {
        let replying = viewModel.replyingTo == ask.id
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text("P\(ask.id)")
                    .font(.caption.weight(.bold))
                    .monospacedDigit()
                    .foregroundStyle(.orange)
                if let at = ask.at {
                    Text(at, format: .dateTime.hour().minute())
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Responder", systemImage: "arrow.uturn.backward") { viewModel.reply(to: ask) }
                    .labelStyle(.iconOnly)
                    .frame(width: 36, height: 30)
                    .contentShape(.rect)
                    .accessibilityLabel("Responder a P\(ask.id)")
                Button("Hecho", systemImage: "checkmark") { viewModel.close(ask, done: true) }
                    .labelStyle(.iconOnly)
                    .frame(width: 36, height: 30)
                    .contentShape(.rect)
                    .foregroundStyle(.green)
                    .accessibilityLabel("Dar P\(ask.id) por hecha")
                Menu {
                    Button("Descartar P\(ask.id)", systemImage: "xmark.circle", role: .destructive) { viewModel.close(ask, done: false) }
                } label: {
                    Image(systemName: "ellipsis")
                        .frame(width: 30, height: 30)
                        .contentShape(.rect)
                }
                .accessibilityLabel("Más opciones de P\(ask.id)")
            }
            .buttonStyle(.plain)
            .font(.callout)
            Text(LocalizedStringKey(ask.text))
                .font(.subheadline)
                .lineLimit(open == ask.id ? nil : 3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
                .onTapGesture { open = open == ask.id ? nil : ask.id }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(.orange.opacity(replying ? 0.18 : 0.08), in: .rect(cornerRadius: 12))
        .overlay {
            RoundedRectangle(cornerRadius: 12).strokeBorder(.orange.opacity(replying ? 0.6 : 0.2), lineWidth: 1)
        }
    }
}

/// Above the composer while your next message answers one of the orchestrator's requests.
struct ReplyingChip: View {
    let ask: RemoteTeamAsk
    let cancel: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "arrow.uturn.backward")
                .foregroundStyle(.orange)
            Text("Respondiendo a **P\(ask.id)** · \(ask.text.replacingOccurrences(of: "\n", with: " "))")
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("No responder a P\(ask.id)", systemImage: "xmark.circle.fill", action: cancel)
                .labelStyle(.iconOnly)
                .foregroundStyle(.secondary)
                .frame(width: 32, height: 32)
                .contentShape(.rect)
        }
        .font(.caption)
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .glassEffect(.regular, in: .capsule)
    }
}
