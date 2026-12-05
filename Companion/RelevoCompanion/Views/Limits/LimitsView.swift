import SwiftUI
import RelevoProtocol

/// Current and weekly limits of every subscription, like the Mac sidebar.
struct LimitsView: View {
    @State private var viewModel: LimitsViewModel

    init(client: CompanionClient) {
        _viewModel = State(initialValue: LimitsViewModel(client: client))
    }

    var body: some View {
        NavigationStack {
            Group {
                if viewModel.hasSnapshot {
                    List {
                        ForEach(viewModel.accounts) { account in
                            Section {
                                AccountLimitsView(account: account)
                            }
                        }
                    }
                    .refreshable { await viewModel.refresh() }
                } else {
                    ContentUnavailableView("No data from the Mac", systemImage: "gauge.with.dots.needle.0percent",
                                           description: Text("Limits appear when you connect to Relevo on the Mac."))
                }
            }
            .navigationTitle("Limits")
        }
    }
}

private struct AccountLimitsView: View {
    let account: RemoteAccount

    var body: some View {
        HStack(spacing: 12) {
            ProviderBadge(account: account, size: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(account.name)
                    .font(.headline)
                Text(account.status?.email ?? account.agentName)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if account.refreshing {
                ProgressView()
            } else if let plan = account.status?.plan {
                Text(plan)
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(.fill.tertiary, in: Capsule())
            }
        }

        if let status = account.status {
            if status.loggedIn == false {
                Label("Not signed in: sign in from the Mac", systemImage: "person.crop.circle.badge.exclamationmark")
                    .foregroundStyle(.orange)
            } else if status.noPlan {
                Label(status.error ?? String(localized: "The plan doesn't include this service"), systemImage: "creditcard.trianglebadge.exclamationmark")
                    .foregroundStyle(.orange)
            } else if status.windows.isEmpty {
                Text(status.error ?? status.note ?? String(localized: "No usage data yet"))
                    .foregroundStyle(.secondary)
            }
            ForEach(status.windows) { window in
                UsageWindowView(window: window)
            }
            if let updated = status.updatedAt {
                Text("Updated \(updated, format: .relative(presentation: .named))")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        } else {
            Text("No usage data yet").foregroundStyle(.secondary)
        }
    }
}
