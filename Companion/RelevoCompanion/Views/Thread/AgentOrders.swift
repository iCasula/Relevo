import SwiftUI
import RelevoMarkdown
import RelevoProtocol

/// An order inside an agent's reply: `<relevo:tarea para="Ejecutor 1">…</relevo:tarea>`.
/// The host acts on them; on the phone they fold into one line each, tap to read the whole order.
struct AgentOrder: Hashable {
    let type: String
    let to: String?
    let body: String
    /// The task, state, parent milestone and milestone it names (tarea="81" estado="descartada" padre="7" hito="15").
    var tarea: String? = nil
    var estado: String? = nil
    var padre: String? = nil
    var hito: String? = nil
    /// The milestones it removes or the one it changes (quitar="80,81", editar="7").
    var quitar: String? = nil
    var editar: String? = nil
    /// Where an order to run commands runs and over what (en="Ejecutor 1", commit="8ac35e8"), whether it is
    /// heavy (pesada="sí", one at a time) and the minutes it may take (tiempo="45").
    var en: String? = nil
    var commit: String? = nil
    var heavy = false
    var minutes: String? = nil

    /// The commands of an order to run them, as the host reads them: one per line, without blank lines,
    /// comments, a prompt («$ ») or code fences. Numbered as the run's result numbers them.
    var commands: [String]? {
        guard type == "ejecutar" || type == "comprobar", quitar == nil else { return nil }
        let lines = body.replacingOccurrences(of: "```[^\n]*\n?", with: "", options: .regularExpression)
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: #"^(?:PS[^>]*>|\$|>)\s+"#, with: "", options: .regularExpression) }
            .filter { !$0.isEmpty && $0.range(of: #"^(#|//|rem\s)"#, options: [.regularExpression, .caseInsensitive]) == nil }
        if type == "comprobar", lines.count == 1, ["no", "ninguna", "quitar"].contains(lines[0].lowercased()) { return nil }
        return lines.isEmpty ? nil : lines
    }

    /// How an order to run commands runs: «In Executor 1 · Over 8ac35e8 · Heavy · Up to 45 min».
    var runDetails: String? {
        guard type == "ejecutar" else { return nil }
        var out: [String] = []
        if let en { out.append(String(localized: "In \(en)")) }
        if let commit { out.append(String(localized: "Over \(commit)")) }
        if heavy { out.append(String(localized: "Heavy, one at a time")) }
        if let minutes = minutes?.filter(\.isNumber), !minutes.isEmpty { out.append(String(localized: "Up to \(minutes) min")) }
        return out.isEmpty ? nil : out.joined(separator: " · ")
    }

    /// The folded row's title: «Close T81», «Sub-milestone of #7», «Task → Executor 1 · #15».
    var title: String {
        let task = tarea.map { "T" + $0.replacingOccurrences(of: "^[Tt]", with: "", options: .regularExpression) }
        switch type {
        case "cerrar": return (isDrop ? String(localized: "Discard") : String(localized: "Close")) + (task.map { " \($0)" } ?? "")
        case "integrar" where task != nil: return String(localized: "Integrate \(task!)")
        case "pausar" where task != nil, "reanudar" where task != nil: return "\(label) \(task!)"
        case "hito" where quitar != nil:
            let list = quitar!.split(whereSeparator: { !$0.isNumber }).map { "#\($0)" }.joined(separator: ", ")
            return String(localized: "Removes \(list)")
        case "hito" where editar != nil: return String(localized: "Changes milestone #\(editar!.filter(\.isNumber))")
        case "hito" where padre != nil: return String(localized: "Sub-milestone of #\(padre!)")
        case "pedir" where quitar != nil: return String(localized: "No longer asks you")
        default: return label + (to.map { " → \($0)" } ?? "") + (type == "tarea" ? hito.map { " · #\($0)" } ?? "" : "")
        }
    }

    private var isDrop: Bool { estado?.lowercased().contains("descart") == true }

    var label: String {
        switch type {
        case "tarea": String(localized: "Task")
        case "urgente": String(localized: "Urgent")
        case "investigar": String(localized: "Research")
        case "respuesta": String(localized: "Answer")
        case "pregunta": String(localized: "Question")
        case "integrar": String(localized: "Integrate")
        case "fin": String(localized: "End")
        case "decision", "decisión": String(localized: "Decision")
        case "descartar": String(localized: "Discard")
        case "hito": String(localized: "Milestone")
        case "hecho": String(localized: "Completed")
        case "aprobar": String(localized: "Allow")
        case "denegar": String(localized: "Deny")
        case "consultar": String(localized: "Ask the user")
        case "pedir": String(localized: "Asks you")
        case "cerrar": String(localized: "Close")
        case "registro": String(localized: "Log")
        case "buscar": String(localized: "Search")
        case "fijar": String(localized: "Pin")
        case "soltar": String(localized: "Unpin")
        case "pausar": String(localized: "Pause")
        case "reanudar": String(localized: "Resume")
        case "auditor": String(localized: "To the auditor")
        case "objetivo": String(localized: "Team goal")
        case "ejecutar": String(localized: "Run commands")
        case "comprobar": String(localized: "Check when done")
        default: type.capitalized
        }
    }

    var symbol: String {
        switch type {
        case "tarea": "arrow.right.circle"
        case "urgente": "exclamationmark.circle"
        case "investigar": "globe"
        case "respuesta": "arrowshape.turn.up.left"
        case "pregunta": "questionmark.circle"
        case "integrar": "arrow.triangle.merge"
        case "fin": "flag.checkered"
        case "decision", "decisión": "checkmark.seal"
        case "descartar": "xmark.circle"
        case "hito": "flag"
        case "hecho": "checkmark.circle"
        case "aprobar": "checkmark.shield"
        case "denegar": "xmark.octagon"
        case "consultar": "hand.raised"
        case "pedir": quitar != nil ? "hand.raised" : "hand.raised.fill"
        case "cerrar": isDrop ? "xmark.circle" : "checkmark.circle"
        case "registro": "doc.text"
        case "buscar": "magnifyingglass"
        case "fijar": "pin.fill"
        case "soltar": "pin.slash"
        case "pausar": "pause.circle"
        case "reanudar": "play.circle"
        case "auditor": "eye"
        case "objetivo": "target"
        case "ejecutar": "terminal"
        case "comprobar": "checkmark.rectangle"
        default: "envelope"
        }
    }

    /// What the orchestrator asks you: always open, in its own colour. One it withdraws (quitar="7") asks nothing.
    var isAsk: Bool { type == "pedir" && quitar == nil }

    /// Team memory (milestones, decisions…), not a message to anyone.
    var isMemo: Bool { ["fin", "decision", "decisión", "descartar", "hito", "objetivo", "hecho", "cerrar", "registro", "buscar", "fijar", "soltar", "pausar", "reanudar", "ejecutar", "comprobar"].contains(type) || (type == "pedir" && quitar != nil) }

    /// Who gets it: from the team when the name is known, else from the name or the kind.
    func recipient(_ roles: [String: RemoteTeamRole]) -> RemoteTeamRole {
        let name = (to ?? "").lowercased()
        if let role = roles[name] { return role }
        if name.contains("investig") || type == "investigar" { return .researcher }
        if name.contains("orquest") || name.isEmpty { return .orchestrator }
        return .executor
    }

    /// Messages to other agents take the colour of whoever gets them; team memory stays grey.
    func tint(_ roles: [String: RemoteTeamRole]) -> Color {
        if isMemo { return .secondary }
        if type == "urgente" { return .red }
        if isAsk || type == "auditor" || to?.lowercased().hasPrefix("auditor") == true { return .purple }
        return recipient(roles).color
    }

    enum Segment: Hashable {
        case text(String)
        case order(AgentOrder)
    }

    private static let tag = try! NSRegularExpression(
        pattern: #"<relevo:(tarea|urgente|investigar|respuesta|pregunta|integrar|fin|decisi[oó]n|descartar|hito|hecho|aprobar|denegar|consultar|pedir|cerrar|registro|buscar|fijar|soltar|pausar|reanudar|auditor|objetivo|ejecutar|comprobar)\b([^>]*?)(?:/>|>([\s\S]*?)</relevo:\1\s*>)"#,
        options: [.caseInsensitive])
    /// Code blocks and one-line code spans, where a tag is only named (`<relevo:pedir>`), not given.
    private static let code = try! NSRegularExpression(pattern: "```[\\s\\S]*?(?:```|$)|``[^\\n]*?``|`[^`\\n]+`")
    private static let mention = try! NSRegularExpression(pattern: "<(?=/?relevo:)", options: [.caseInsensitive])
    private static let attr = try! NSRegularExpression(pattern: #"\b(?:para|de)\s*=\s*(?:["“']([^"”']+)["”']|([^\s"”'>/]+))"#, options: [.caseInsensitive])

    /// The reply cut into prose and orders, in order. Tags inside code blocks and code spans stay text (as the host
    /// reads them): their «<» is hidden while reading, at the same length so positions hold. Read as an order, a
    /// named tag would swallow the text up to the real tag's end.
    static func segments(in text: String) -> [Segment] {
        guard text.contains("<relevo:") else { return [.text(text)] }
        let ns = text as NSString
        let whole = NSRange(location: 0, length: ns.length)
        let scan = NSMutableString(string: text)
        for m in code.matches(in: text, range: whole) {
            let span = ns.substring(with: m.range)
            let hidden = mention.stringByReplacingMatches(in: span, range: NSRange(location: 0, length: (span as NSString).length), withTemplate: "\u{0}")
            scan.replaceCharacters(in: m.range, with: hidden)
        }
        let read = scan as String
        var out: [Segment] = []
        var cursor = 0
        func addText(_ upTo: Int) {
            guard upTo > cursor else { return }
            let chunk = ns.substring(with: NSRange(location: cursor, length: upTo - cursor)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !chunk.isEmpty { out.append(.text(chunk)) }
        }
        for m in tag.matches(in: read, range: whole) {
            addText(m.range.location)
            let type = ns.substring(with: m.range(at: 1)).lowercased()
            let attrs = m.range(at: 2).location == NSNotFound ? "" : ns.substring(with: m.range(at: 2))
            let body = m.range(at: 3).location == NSNotFound ? "" : ns.substring(with: m.range(at: 3))  // the text's own, mentions as they were
            var to: String?
            if let a = attr.firstMatch(in: attrs, range: NSRange(location: 0, length: (attrs as NSString).length)) {
                let r = a.range(at: 1).location != NSNotFound ? a.range(at: 1) : a.range(at: 2)
                if r.location != NSNotFound { to = (attrs as NSString).substring(with: r).trimmingCharacters(in: .whitespaces) }
            }
            func named(_ name: String) -> String? {
                guard let re = try? NSRegularExpression(pattern: "\\b\(name)\\s*=\\s*(?:[\"“']([^\"”']+)[\"”']|([^\\s\"”'>/]+))", options: [.caseInsensitive]),
                      let a = re.firstMatch(in: attrs, range: NSRange(location: 0, length: (attrs as NSString).length)) else { return nil }
                let r = a.range(at: 1).location != NSNotFound ? a.range(at: 1) : a.range(at: 2)
                return r.location == NSNotFound ? nil : (attrs as NSString).substring(with: r).trimmingCharacters(in: .whitespaces)
            }
            let heavy = (named("pesada") ?? named("larga")).map { ["sí", "si", "yes", "true", "1"].contains($0.lowercased()) } ?? false
            out.append(.order(AgentOrder(type: type, to: to, body: body.trimmingCharacters(in: .whitespacesAndNewlines),
                                         tarea: named("tarea"), estado: named("estado"), padre: named("padre"), hito: named("hito"),
                                         quitar: named("quitar"), editar: named("editar"),
                                         en: named("en") ?? named("carpeta"), commit: named("commit") ?? named("rama"),
                                         heavy: heavy, minutes: named("tiempo") ?? named("minutos"))))
            cursor = m.range.location + m.range.length
        }
        addText(ns.length)
        return out
    }

    /// First line of a message without the markdown marks, for a folded row.
    static func preview(_ text: String) -> String {
        let line = text.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first { !$0.isEmpty && !$0.hasPrefix("```") && !$0.allSatisfy { "-|:".contains($0) } } ?? ""
        return line.replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: #"^(#+|[-*+>]|\d+[.)])\s+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: "`", with: "")
    }
}

/// An agent's reply with its orders folded: the prose as usual, each order one tappable line.
struct ReplyWithOrders: View {
    let text: String
    let itemId: String
    let expanded: Set<String>
    let toggle: (String) -> Void
    /// Team members by lowercased name, to colour each order by who gets it.
    var roles: [String: RemoteTeamRole] = [:]

    var body: some View {
        let segments = AgentOrder.segments(in: text)
        if segments.count == 1, case .text = segments[0] {
            MarkdownText(text: text)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(segments.enumerated()), id: \.offset) { index, segment in
                    switch segment {
                    case .text(let prose):
                        MarkdownText(text: prose)
                    case .order(let order):
                        let id = "\(itemId)#order\(index)"
                        OrderRow(order: order, tint: order.tint(roles), isExpanded: order.isAsk || expanded.contains(id)) { toggle(id) }
                    }
                }
            }
        }
    }
}

private struct OrderRow: View {
    let order: AgentOrder
    let tint: Color
    let isExpanded: Bool
    let toggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { toggle() }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Image(systemName: order.symbol)
                        .foregroundStyle(tint)
                    Text(order.title)
                        .fontWeight(order.isMemo ? .medium : .semibold)
                        .foregroundStyle(order.isMemo ? .secondary : .primary)
                        .layoutPriority(1)
                    if !isExpanded, !order.body.isEmpty {
                        Text(AgentOrder.preview(order.body))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if !order.body.isEmpty, !order.isAsk {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    }
                }
                .font(.footnote)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(order.body.isEmpty)
            .allowsHitTesting(!order.isAsk)
            .accessibilityLabel(order.title)
            .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")

            if isExpanded {
                Divider()
                if let commands = order.commands {
                    CommandList(commands: commands, details: order.runDetails)
                        .padding(12)
                } else {
                    MarkdownText(text: order.body)
                        .padding(12)
                }
            }
        }
        .background {
            let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
            if order.isMemo {
                shape.fill(Color.secondary.opacity(0.05))
                    .overlay(shape.strokeBorder(Color.secondary.opacity(0.35), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
            } else {
                shape.fill(tint.opacity(0.12))
                    .overlay(shape.strokeBorder(tint.opacity(0.3)))
            }
        }
        .overlay(alignment: .leading) {
            if !order.isMemo {
                UnevenRoundedRectangle(topLeadingRadius: 12, bottomLeadingRadius: 12)
                    .fill(tint)
                    .frame(width: 3)
            }
        }
        .clipShape(.rect(cornerRadius: 12, style: .continuous))
    }
}

/// The commands of an order to run them, one per line and numbered (as the result names them); a long one wraps.
private struct CommandList: View {
    let commands: [String]
    let details: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let details {
                Text(details)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(commands.enumerated()), id: \.offset) { index, line in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(index + 1)")
                            .monospacedDigit()
                            .foregroundStyle(.tertiary)
                            .frame(minWidth: 14, alignment: .trailing)
                        Text(line)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .font(.system(.footnote, design: .monospaced))
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .textSelection(.enabled)
    }
}

/// What the agent is doing right now. A long command folds to one line; tap to read it whole.
struct WorkingRow: View {
    let text: String?
    @State private var isExpanded = false

    private var isLong: Bool {
        guard let text else { return false }
        return text.count > 60 || text.contains("\n")
    }

    var body: some View {
        Button {
            withAnimation(.snappy(duration: 0.2)) { isExpanded.toggle() }
        } label: {
            HStack(alignment: isExpanded ? .top : .center, spacing: 8) {
                ProgressView()
                Text(text ?? String(localized: "Working…"))
                    .font(isLong ? .system(.footnote, design: .monospaced) : .callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(isExpanded ? nil : 1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if isLong {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                }
            }
            .padding(.vertical, 4)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(!isLong)
        .accessibilityValue(isLong ? (isExpanded ? "Expanded" : "Collapsed") : "")
    }
}
