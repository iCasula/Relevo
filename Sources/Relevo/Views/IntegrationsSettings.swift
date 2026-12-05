import SwiftUI
import AppKit

/// Settings › Integrations: window capture and the MCP server for outside agents.
struct IntegrationsSettings: View {
    @Environment(AppStore.self) private var store
    @State private var showToken = false
    @State private var token = ""

    var body: some View {
        Form {
            Section {
                Toggle("Capture windows with \(WindowCapture.shortcutLabel)", isOn: binding(\.captureEnabled))
                Toggle("Include the window's text and controls", isOn: binding(\.captureIncludeText))
                    .disabled(!store.settings.captureEnabled)
                HStack {
                    Button("Capture now") { WindowCapture.captureIntoDraft(store: store) }
                    Button("Open captures folder") {
                        try? FileManager.default.createDirectory(at: WindowCapture.folder, withIntermediateDirectories: true)
                        NSWorkspace.shared.open(WindowCapture.folder)
                    }
                }
                Text("With the shortcut, Relevo captures the window in front of you (the simulator, the browser…) and adds it to the message you're writing. With the text included, the agent knows what each button is and where it is. It asks for Screen Recording permission and, for the text, Accessibility.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } header: {
                Text("Window capture")
            }

            Section {
                Toggle("Let external agents use Relevo (MCP)", isOn: binding(\.mcpEnabled))
                Picker("Access", selection: binding(\.mcpFullAccess)) {
                    Text("Read-only: projects, threads, usage and accounts").tag(false)
                    Text("Full: also create threads, write, stop and hand over").tag(true)
                }
                .disabled(!store.settings.mcpEnabled)
                LabeledContent("Address", value: MCPServer.shared.url)
                if let error = MCPServer.shared.lastError, store.settings.mcpEnabled {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange).font(.caption)
                }
                LabeledContent("Connect") {
                    HStack {
                        Button("Copy for Claude Code") { copy(claudeCommand) }
                            .help("claude mcp add command with the address and the token")
                        Button("Copy for Codex") { copy(codexConfig) }
                            .help("Block for ~/.codex/config.toml; the token goes in the RELEVO_MCP_TOKEN variable")
                    }
                }
                .disabled(!store.settings.mcpEnabled)
                LabeledContent("Token") {
                    HStack {
                        Button(showToken ? "Hide" : "Show") {
                            if !showToken { token = MCPServer.shared.token }
                            showToken.toggle()
                        }
                        Button("New token") {
                            token = MCPServer.shared.regenerateToken()
                            showToken = true
                        }
                        .help("Agents that are already connected lose access")
                    }
                }
                .disabled(!store.settings.mcpEnabled)
                if showToken {
                    Text(token).font(.caption.monospaced()).textSelection(.enabled)
                }
                Text("A Claude Code or Codex in your terminal can see your threads and, with full access, start and steer them. It only listens on this Mac (127.0.0.1) and asks for the token; with “New token”, agents that are already connected lose access.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } header: {
                Text("External agents (MCP)")
            }
        }
        .formStyle(.grouped)
    }

    private var claudeCommand: String {
        "claude mcp add --transport http relevo \(MCPServer.shared.url) --header \"Authorization: Bearer \(MCPServer.shared.token)\""
    }

    private var codexConfig: String {
        """
        # ~/.codex/config.toml  (and export RELEVO_MCP_TOKEN=\(MCPServer.shared.token))
        [mcp_servers.relevo]
        url = "\(MCPServer.shared.url)"
        bearer_token_env_var = "RELEVO_MCP_TOKEN"
        """
    }

    private func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        store.flash(String(localized: "Copied"))
    }

    private func binding<T>(_ key: WritableKeyPath<AppSettings, T>) -> Binding<T> {
        Binding(get: { store.settings[keyPath: key] }, set: { v in store.updateSettings { $0[keyPath: key] = v } })
    }
}
