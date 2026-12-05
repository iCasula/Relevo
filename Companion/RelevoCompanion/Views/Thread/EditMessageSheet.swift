import SwiftUI

/// Rewrites a message of yours before it goes: one waiting in the host's queue (it keeps its place) or one
/// waiting on this iPhone for the connection.
struct EditMessageSheet: View {
    let editing: ThreadViewModel.Editing
    let save: (String) -> Void
    @State private var text: String
    @FocusState private var focused: Bool
    @Environment(\.dismiss) private var dismiss

    init(editing: ThreadViewModel.Editing, save: @escaping (String) -> Void) {
        self.editing = editing
        self.save = save
        _text = State(initialValue: editing.text)
    }

    private var note: String {
        switch editing.target {
        case .queued: String(localized: "It keeps its place in the queue: it goes out like this when its turn comes.")
        case .waiting: String(localized: "It hasn't been sent yet: it will go out like this as soon as the connection is back.")
        }
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                Text(note)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                TextEditor(text: $text)
                    .focused($focused)
                    .scrollContentBackground(.hidden)
                    .padding(8)
                    .background(.fill.quaternary, in: .rect(cornerRadius: 12))
            }
            .padding(16)
            .navigationTitle("Edit the message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", role: .cancel) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", systemImage: "checkmark") {
                        save(text)
                        dismiss()
                    }
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear { focused = true }
        }
        .presentationDetents([.medium, .large])
    }
}
