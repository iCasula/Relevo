import SwiftUI
import RelevoProtocol

extension Color {
    /// "#RRGGBB" → Color (falls back to gray).
    init(hex: String) {
        let digits = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        guard digits.count == 6, let value = UInt32(digits, radix: 16) else {
            self = .gray
            return
        }
        self.init(.sRGB,
                  red: Double((value >> 16) & 0xFF) / 255,
                  green: Double((value >> 8) & 0xFF) / 255,
                  blue: Double(value & 0xFF) / 255)
    }
}

extension RemoteAccount {
    var tintColor: Color { Color(hex: tint) }

    func model(_ id: String?) -> RemoteModel? {
        guard let id else { return nil }
        return models.first { $0.id == id }
    }

    func modelName(_ id: String?) -> String {
        model(id)?.name ?? ((id?.isEmpty ?? true) ? String(localized: "Default") : id!)
    }

    /// For tight spots: "Default (Opus 5.5)" → "Opus 5.5". The host names it in its own language: English hosts
    /// write "Default (…)", Spanish ones «Predeterminado (…)».
    func shortModelName(_ id: String?) -> String {
        let name = modelName(id)
        for prefix in ["Default (", "Predeterminado ("] where name.hasPrefix(prefix) && name.hasSuffix(")") {
            return String(name.dropFirst(prefix.count).dropLast())
        }
        return name
    }

    /// Short status shown next to the name in pickers ("exhausted", "not signed in"…).
    var availabilityNote: String? {
        guard let s = status else { return nil }
        if s.loggedIn == false { return String(localized: "not signed in") }
        if s.noPlan { return String(localized: "plan without access") }
        if s.exhausted { return String(localized: "exhausted") }
        if !s.windows.isEmpty { return String(localized: "\(Int(s.maxPercent.rounded()))% used") }
        return nil
    }
}

extension RemoteWindow {
    var tint: Color {
        if percent >= 90 { return .red }
        if percent >= 70 { return .orange }
        return .green
    }
}

extension RemoteMode {
    var label: String {
        switch self {
        case .ask: String(localized: "Ask permission")
        case .autoEdit: String(localized: "Auto-edit")
        case .full: String(localized: "Full access")
        case .plan: String(localized: "Plan only")
        }
    }

    var symbol: String {
        switch self {
        case .ask: "hand.raised"
        case .autoEdit: "pencil.line"
        case .full: "bolt.shield"
        case .plan: "list.bullet.clipboard"
        }
    }

    var help: String {
        switch self {
        case .ask: String(localized: "The agent asks for approval before running commands or editing.")
        case .autoEdit: String(localized: "Edits files without asking; asks permission for commands.")
        case .full: String(localized: "No confirmations. Use it only in projects you trust.")
        case .plan: String(localized: "Read-only: analyses and proposes a plan without touching anything.")
        }
    }
}

enum EffortLabel {
    static func name(_ effort: String) -> String {
        switch effort.lowercased() {
        case "none": String(localized: "No reasoning")
        case "minimal": String(localized: "Minimal")
        case "low": String(localized: "Low")
        case "medium": String(localized: "Medium")
        case "high": String(localized: "High")
        case "xhigh": String(localized: "Very high")
        case "max": String(localized: "Maximum")
        case "ultra": "Ultra"
        case "disabled": String(localized: "Off")
        case "enabled": String(localized: "On")
        default: effort.capitalized
        }
    }
}

enum ResetFormatter {
    /// "at 19:16", "tomorrow 0:59", "Thu 1:00"…
    static func string(_ date: Date?) -> String? {
        guard let date else { return nil }
        let interval = date.timeIntervalSinceNow
        if interval <= 0 { return String(localized: "available now") }
        let calendar = Calendar.current
        let time = date.formatted(date: .omitted, time: .shortened)
        if calendar.isDateInToday(date) { return String(localized: "at \(time)") }
        if calendar.isDateInTomorrow(date) { return String(localized: "tomorrow \(time)") }
        if interval < 7 * 86_400 { return date.formatted(.dateTime.weekday(.abbreviated)) + " " + time }
        return date.formatted(date: .abbreviated, time: .shortened)
    }
}
