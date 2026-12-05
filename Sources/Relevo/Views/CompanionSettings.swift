import SwiftUI
import AppKit
import CoreImage.CIFilterBuiltins

/// Settings › iPhone: turn on remote control and pair Relevo Companion with a QR code.
struct CompanionSettings: View {
    @Environment(AppStore.self) private var store
    @State private var server = CompanionServer.shared
    @State private var confirmUnpair = false
    @State private var pairingVersion = 0

    var body: some View {
        Form {
            Section {
                Toggle(isOn: Binding(get: { store.settings.companionEnabled }, set: { v in store.updateSettings { $0.companionEnabled = v } })) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Allow controlling Relevo from the iPhone")
                        Text("Relevo Companion connects over the local network with TLS encryption and a key that only the paired iPhone has. From the iPhone you can send messages, approve permissions and turn on full access.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                if store.settings.companionEnabled {
                    LabeledContent("Status") {
                        if server.isListening, let port = server.port {
                            Label("Waiting for connections on port \(String(port))", systemImage: "dot.radiowaves.left.and.right")
                                .foregroundStyle(.green)
                        } else {
                            Text(server.lastError ?? String(localized: "Starting…")).foregroundStyle(.orange)
                        }
                    }
                    if let error = server.lastError, server.isListening {
                        Text(error).font(.caption).foregroundStyle(.orange)
                    }
                }
            }

            if store.settings.companionEnabled, let pairing = server.pairing {
                Section("Pair an iPhone") {
                    HStack(alignment: .top, spacing: 18) {
                        QRCodeView(text: pairing.url.absoluteString)
                            .frame(width: 168, height: 168)
                            .id(pairingVersion)
                        VStack(alignment: .leading, spacing: 8) {
                            Text("1. Open the Camera on the iPhone and point it at this code.")
                            Text("2. Tap the banner to open it in the Relevo app.")
                            Text("You can also send yourself the link (AirDrop, Messages) and open or paste it in the app.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            HStack {
                                Button("Copy link") {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString(pairing.url.absoluteString, forType: .string)
                                    store.flash(String(localized: "Pairing link copied"))
                                }
                                Button("Unpair iPhones…", role: .destructive) { confirmUnpair = true }
                            }
                            .padding(.top, 4)
                        }
                        .font(.callout)
                    }
                    .padding(.vertical, 4)
                }

                Section("Away from home (optional)") {
                    TextField("Fixed address", text: Binding(get: { store.settings.companionHost ?? "" },
                                                              set: { v in store.updateSettings { $0.companionHost = v.isEmpty ? nil : v } }),
                              prompt: Text("e.g. 100.64.0.12 or mac.tailnet.ts.net"))
                    Text("On the same Wi‑Fi the iPhone finds the Mac by itself, and it learns its addresses (\(CompanionCredentials.localAddresses().joined(separator: ", "))) so it can also reach it through a VPN that reaches this network, such as WireGuard. Enter another address here only if your VPN uses a different one (e.g. Tailscale's) and scan the code again.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                LiveActivitySettings()

                Section("Connected iPhones") {
                    if server.devices.isEmpty {
                        Text("None right now").foregroundStyle(.secondary)
                    } else {
                        ForEach(server.devices) { device in
                            LabeledContent {
                                Text(device.connectedAt, style: .relative)
                            } label: {
                                Label(device.name, systemImage: "iphone")
                            }
                        }
                    }
                }
            }
        }
        .formStyle(.grouped)
        .confirmationDialog("Unpair all iPhones?", isPresented: $confirmUnpair) {
            Button("Unpair", role: .destructive) {
                server.unpairAll()
                pairingVersion += 1
            }
        } message: {
            Text("A new key is generated. You'll have to scan the code again on each iPhone.")
        }
    }
}

struct QRCodeView: View {
    let text: String

    var body: some View {
        if let image = Self.image(for: text) {
            Image(nsImage: image)
                .interpolation(.none)
                .resizable()
                .padding(8)
                .background(.white, in: RoundedRectangle(cornerRadius: 10))
        } else {
            Image(systemName: "qrcode").font(.largeTitle)
        }
    }

    static func image(for text: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)) else { return nil }
        let rep = NSCIImageRep(ciImage: output)
        let image = NSImage(size: rep.size)
        image.addRepresentation(rep)
        return image
    }
}

/// APNs key so the Mac can keep the iPhone Live Activity current while the app is closed.
private struct LiveActivitySettings: View {
    @Environment(AppStore.self) private var store
    @State private var pusher = LiveActivityPusher.shared

    var body: some View {
        Section {
            Text("To keep the iPhone's Lock Screen and Dynamic Island up to date while the app is closed, the Mac sends the updates through Apple's notification service (APNs) with your own key. Without it, the activity only updates while the app is open.")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField("Team ID", text: binding(\.apnsTeamId), prompt: Text("10 characters, e.g. ABCDE12345"))
            TextField("Key ID", text: binding(\.apnsKeyId), prompt: Text("APNs key ID"))
            LabeledContent("APNs key (.p8)") {
                HStack {
                    if pusher.hasKey {
                        Label("Saved in the Keychain", systemImage: "checkmark.seal.fill").foregroundStyle(.green)
                        Button("Remove", role: .destructive) { pusher.removeKey() }
                    }
                    Button(pusher.hasKey ? "Change…" : "Choose file…") { chooseKey() }
                }
            }
            if !pusher.registrations.isEmpty {
                ForEach(pusher.registrations, id: \.deviceId) { r in
                    LabeledContent {
                        Text([r.activityToken != nil ? String(localized: "activity running") : nil,
                              r.pushToStartToken != nil ? String(localized: "can start on its own") : nil,
                              r.environment == "production" ? String(localized: "production") : String(localized: "development")]
                            .compactMap { $0 }.joined(separator: " · "))
                            .foregroundStyle(.secondary)
                    } label: {
                        Label(r.deviceName, systemImage: "iphone")
                    }
                }
            }
            HStack {
                Button("Send status now") { pusher.sendTest() }
                    .disabled(!pusher.isConfigured)
                if let result = pusher.lastResult {
                    Text(result).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
            }
        } header: {
            Text("Live Activities")
        } footer: {
            Text("Create the key at developer.apple.com › Certificates, Identifiers & Profiles › Keys › “+” › Apple Push Notifications service (APNs). The Team ID is shown under Membership. The key is stored in your Keychain and only used to talk to APNs.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private func binding(_ keyPath: WritableKeyPath<AppSettings, String?>) -> Binding<String> {
        Binding(get: { store.settings[keyPath: keyPath] ?? "" },
                set: { v in store.updateSettings { $0[keyPath: keyPath] = v.trimmingCharacters(in: .whitespaces).isEmpty ? nil : v.trimmingCharacters(in: .whitespaces) } })
    }

    private func chooseKey() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.init(filenameExtension: "p8") ?? .data]
        panel.allowsOtherFileTypes = true
        panel.message = String(localized: "Choose the APNs key (AuthKey_XXXXXXXXXX.p8) you downloaded from developer.apple.com")
        guard panel.runModal() == .OK, let url = panel.url, let pem = try? String(contentsOf: url, encoding: .utf8) else { return }
        if pusher.saveKey(pem: pem) {
            // AuthKey_<KEYID>.p8: fill the Key ID if it's still empty.
            let name = url.deletingPathExtension().lastPathComponent
            if (store.settings.apnsKeyId ?? "").isEmpty, name.hasPrefix("AuthKey_") {
                store.updateSettings { $0.apnsKeyId = String(name.dropFirst("AuthKey_".count)) }
            }
        }
    }
}
