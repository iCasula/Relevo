import SwiftUI
import UIKit
import RelevoProtocol

/// The conversation as one text, so a selection can run across paragraphs and messages
/// (SwiftUI only selects inside a single block). Opens at the last message.
struct SelectableTranscriptSheet: View {
    let text: NSAttributedString
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SelectableTextView(text: text)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle("Select text")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Copy all", systemImage: "doc.on.doc") { UIPasteboard.general.string = text.string }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
        }
    }
}

private struct SelectableTextView: UIViewRepresentable {
    let text: NSAttributedString

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.dataDetectorTypes = [.link]
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: 16, left: 12, bottom: 32, right: 12)
        view.attributedText = text
        // Start at the end: the latest messages are the ones you usually want.
        DispatchQueue.main.async {
            view.layoutIfNeeded()
            view.scrollRangeToVisible(NSRange(location: max(0, text.length - 1), length: 1))
        }
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {}
}

extension ThreadViewModel {
    /// Messages (yours, the agent's and the team's) with who and when; commands and reasoning left out.
    var selectableTranscript: NSAttributedString {
        let out = NSMutableAttributedString()
        let head: [NSAttributedString.Key: Any] = [.font: UIFont.preferredFont(forTextStyle: .caption1).bold(), .foregroundColor: UIColor.secondaryLabel]
        let body: [NSAttributedString.Key: Any] = [.font: UIFont.preferredFont(forTextStyle: .body), .foregroundColor: UIColor.label]
        let time = Date.FormatStyle.dateTime.hour().minute()
        for item in items {
            let who: String
            switch item.kind {
            case .user: who = item.from.map { "\($0.name)" } ?? String(localized: "You")
            case .assistant:
                let name = account(item.accountId)?.name ?? String(localized: "Agent")
                who = item.to.map { "\(name) → \($0.name)" } ?? name
            case .error: who = "Error"
            case .notice: who = String(localized: "Notice")
            default: continue
            }
            let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            if out.length > 0 { out.append(NSAttributedString(string: "\n\n", attributes: body)) }
            out.append(NSAttributedString(string: "\(who) · \(item.date.formatted(time))\n", attributes: head))
            out.append(NSAttributedString(string: text, attributes: body))
        }
        return out
    }
}

private extension UIFont {
    func bold() -> UIFont { fontDescriptor.withSymbolicTraits(.traitBold).map { UIFont(descriptor: $0, size: 0) } ?? self }
}
