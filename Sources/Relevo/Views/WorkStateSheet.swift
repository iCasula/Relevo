import SwiftUI
import AppKit

/// Shows the trace-based work state — exactly what another agent receives on a handoff.
struct WorkStateSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let thread: ThreadModel
    let project: Project
    @State private var text: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Work state").font(.title3.weight(.semibold))
                    Text("Recorded live in SQLite: it works even if the agent has run out of quota")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button {
                    if let text {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(text, forType: .string)
                    }
                } label: {
                    Label("Copy", systemImage: "doc.on.doc")
                }
                .disabled(text == nil)
                Button("Close") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(16)
            Divider()
            ScrollView {
                if let text {
                    MarkdownText(text: text.isEmpty ? String(localized: "No trace for this thread yet.") : text)
                        .padding(20)
                } else {
                    ProgressView("Reading the trace and git…")
                        .frame(maxWidth: .infinity)
                        .padding(40)
                }
            }
        }
        .frame(width: 720, height: 620)
        .task {
            let git = await GitSnapshot.capture(store.workPath(thread) ?? project.path)
            text = WorkState.markdown(thread: thread, project: project, store: store, git: git)
        }
    }
}
