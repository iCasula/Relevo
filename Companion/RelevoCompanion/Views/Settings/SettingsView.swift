import SwiftUI

struct SettingsView: View {
    @State private var viewModel: SettingsViewModel
    @AppStorage("showTurnUsage") private var showTurnUsage = true
    @State private var confirmUnpair = false
    @State private var confirmHostUpdate = false
    @State private var addingHost = false

    init(client: CompanionClient) {
        _viewModel = State(initialValue: SettingsViewModel(client: client))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach(viewModel.hosts, id: \.serverId) { host in
                        Button {
                            viewModel.switchHost(to: host.serverId)
                        } label: {
                            HStack {
                                Label(host.name, systemImage: "server.rack")
                                Spacer()
                                if host.serverId == viewModel.activeHostId {
                                    Image(systemName: "checkmark").foregroundStyle(.tint)
                                }
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                    Button("Add another host", systemImage: "plus") { addingHost = true }
                } header: {
                    Text("Hosts")
                } footer: {
                    Text("Each Mac or server running Relevo is a host with its own projects and threads. The one in use is the one you see in Threads; tap the title to switch.")
                }

                Section("In use") {
                    LabeledContent("Name", value: viewModel.macName)
                    LabeledContent("Status") {
                        Text(viewModel.stateDescription)
                            .foregroundStyle(viewModel.state == .connected ? .green : .secondary)
                            .multilineTextAlignment(.trailing)
                    }
                    if let route = viewModel.route {
                        LabeledContent("Connected via", value: route)
                    }
                    LabeledContent("Automatic handoff", value: viewModel.autoRelay ? String(localized: "On") : String(localized: "Off"))
                    Button("Reconnect", systemImage: "arrow.clockwise", action: viewModel.reconnect)
                }

                Section {
                    Toggle("Usage of each message", isOn: $showTurnUsage)
                } header: {
                    Text("Conversation")
                } footer: {
                    Text("Tokens, cache and cost (API equivalent) under each reply, and what switching model or provider cost.")
                }

                if let mode = viewModel.suggestMode {
                    Section {
                        Picker("Choose the model for the task", selection: Binding(get: { mode }, set: { viewModel.setSuggestMode($0) })) {
                            Text("Off").tag("off")
                            Text("Suggest (accepted with one tap)").tag("suggest")
                            Text("Apply automatically").tag("auto")
                        }
                    } header: {
                        Text("Relevo suggests")
                    } footer: {
                        Text("As you type, \(viewModel.macName) suggests the subscription, model and reasoning for the task. Off, it doesn't suggest anything in any thread, here or on the computer.")
                    }
                }

                Section {
                    Toggle("Live Activity", isOn: $viewModel.liveActivitiesEnabled)
                    if !viewModel.systemAllowsLiveActivities {
                        Label("Live Activities are turned off for Relevo in the iPhone's Settings.", systemImage: "exclamationmark.triangle")
                            .font(.footnote)
                            .foregroundStyle(.orange)
                    }
                } header: {
                    Text("Lock Screen")
                } footer: {
                    Text("Shows on the Lock Screen and in the Dynamic Island what the agent is doing and whether it needs you; permission requests can be answered from there. With the app closed, it updates if you've added your APNs key on the Mac (Settings › iPhone).")
                }

                if viewModel.canSetNotify {
                    Section {
                        ForEach(SettingsViewModel.notifyKinds, id: \.id) { kind in
                            Toggle(kind.title, isOn: Binding(get: { viewModel.notifies(kind.id) }, set: { viewModel.setNotify(kind.id, $0) }))
                        }
                    } header: {
                        Text("Notifications from \(viewModel.macName)")
                    } footer: {
                        Text("What this host notifies you of. Everything else stays in the thread and in the team's log for when you come back. “The team has stopped” includes the orchestrator not responding or the team pausing because of its budget.")
                    }
                }

                Section {
                    TextField("Address (e.g. 100.64.0.12)", text: $viewModel.host)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Port (47820)", text: $viewModel.port)
                        .keyboardType(.numberPad)
                    Button("Save address", action: viewModel.saveAddress)
                } header: {
                    Text("Away from home")
                } footer: {
                    if let addresses = viewModel.knownAddresses {
                        Text("With a VPN that reaches the Mac's network (WireGuard, Tailscale…), the iPhone tries its addresses by itself: \(addresses). Enter another one here only if your VPN uses a different one.")
                    } else {
                        Text("On the same Wi‑Fi the iPhone finds the Mac by itself. Connect once at home so it learns its addresses; after that it also reaches it through a VPN (WireGuard, Tailscale…). Or enter the Mac's address here.")
                    }
                }

                if viewModel.canUpdateHost {
                    Section {
                        LabeledContent("\(viewModel.macName) version", value: viewModel.hostVersion ?? "–")
                        Text(viewModel.hostUpdate?.summary ?? String(localized: "Not checked yet"))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        if let error = viewModel.hostUpdate?.error {
                            Text(error).font(.footnote).foregroundStyle(.orange)
                        }
                        Button("Check for updates", action: viewModel.checkHostUpdate)
                            .disabled(viewModel.hostUpdate?.applying == true)
                        if viewModel.hostUpdate?.available == true, viewModel.hostUpdate?.pendingRestart == nil, let latest = viewModel.hostUpdate?.latest {
                            Button("Update to \(latest)") { confirmHostUpdate = true }
                                .disabled(viewModel.hostUpdate?.applying == true)
                        }
                    } header: {
                        Text("Host updates")
                    } footer: {
                        Text("The host installs its signed version and restarts when none of its agents is working: no turn is cut short.")
                    }
                }

                Section {
                    Button("Unpair \(viewModel.macName)", role: .destructive) { confirmUnpair = true }
                } footer: {
                    Text("Forgets this host on this iPhone. To remove access for every iPhone from a Mac, use “Unpair iPhones…” in Relevo › Settings › iPhone.")
                }

                Section {
                    LabeledContent("Version", value: viewModel.appVersion)
                } footer: {
                    Text("The connection is encrypted (TLS) with a key only your Mac and this iPhone have. Relevo doesn't use any external server.")
                }
            }
            .navigationTitle("Settings")
            .confirmationDialog("Update \(viewModel.macName) to \(viewModel.hostUpdate?.latest ?? String(localized: "the latest version"))?", isPresented: $confirmHostUpdate, titleVisibility: .visible) {
                Button("Update", action: viewModel.applyHostUpdate)
            } message: {
                Text("It installs now and the host restarts as soon as no agent is working. During the restart you'll see it disconnected for a few seconds.")
            }
            .confirmationDialog("Unpair \(viewModel.macName)?", isPresented: $confirmUnpair, titleVisibility: .visible) {
                Button("Unpair", role: .destructive, action: viewModel.unpair)
            } message: {
                Text("You'll have to scan its code again to connect.")
            }
            .sheet(isPresented: $addingHost) {
                PairingView(client: viewModel.client)
            }
            .onChange(of: viewModel.activeHostId) {
                addingHost = false
                viewModel.reloadAddress()
                viewModel.reloadNotify()
            }
        }
    }
}
