import Foundation
import SwiftUI

/// Grok Build, SpaceXSI's coding agent CLI (`grok`), signed in with your own Grok plan. Chat over the Agent Client
/// Protocol it documents for other programs (`grok agent stdio`), after an `authenticate` call with the sign-in
/// that `grok login` cached. Relevo never sees that sign-in: it runs in Terminal. Grok Build reports no quota to
/// other programs, so only the sign-in is checked.
final class GrokProvider: Provider {
    let kind = ProviderKind.grok

    let info = ProviderInfo(
        displayName: "Grok Build", shortName: "Grok", agentName: "Grok Build",
        symbol: "slash.circle", tint: Color(red: 0.12, green: 0.12, blue: 0.12),
        auth: .cliLogin(help: String(localized: "Opens Terminal with `grok login` to sign in with your own Grok plan.")),
        isolation: IsolationSpec(label: String(localized: "Configuration folder (GROK_HOME)")) { dir, env in env["GROK_HOME"] = dir },
        missingBinaryHelp: String(localized: "Can't find Grok Build (`grok`). Install it as its documentation says, at docs.grok.com.")
    )

    /// `--no-auto-update`: Grok's documentation asks ACP clients and scripts to skip its background update checks.
    let acp = ACPConfig(args: ["--no-auto-update", "agent", "stdio"],
                        loginHint: String(localized: "Grok Build needs you to sign in: Settings › Subscriptions › Grok › Sign in."),
                        authenticate: GrokProvider.authMethod)

    var fallbackModels: [ModelOption] { [ModelOption(id: "", name: String(localized: "Default"))] }

    /// The sign-in `grok login` cached, when `initialize` offers it (nil: not signed in).
    static func authMethod(_ initialize: JSONObject?) -> String? {
        let offered = (initialize?["authMethods"] as? [JSONObject] ?? []).compactMap { $0.str("id") }
        return offered.contains("cached_token") ? "cached_token" : nil
    }

    func launch(for account: Account, env: [String: String], executableOverride: String?) -> Launch? {
        guard let path = resolve(cliCandidates("grok", extra: ["\(NSHomeDirectory())/.grok/bin/grok"]), override: executableOverride) else { return nil }
        return Launch(executable: path, environment: env)
    }

    @MainActor func makeSession(account: Account, cwd: String, model: String, mode: PermissionMode, resumeId: String?) -> AgentSession {
        ACPAgent(account: account, config: acp, cwd: cwd, model: model, mode: mode, resumeId: resumeId)
    }

    @MainActor func login(_ account: Account, store: AppStore) {
        guard let launch = Binaries.launch(for: account) else { store.flash(info.missingBinaryHelp); return }
        TerminalLauncher.run(Binaries.commandLine(launch, extraArgs: ["login"]),
                             title: String(localized: "Sign in to Grok Build (\(account.name)) with your own Grok plan."))
    }

    /// Signed in when `grok login` has written its sign-in file; without it, Grok's own `initialize` answer says.
    @MainActor func probe(_ account: Account) async -> AccountProbe {
        guard let launch = Binaries.launch(for: account) else {
            return AccountProbe(status: AccountStatus(error: String(localized: "`grok` CLI not found")))
        }
        let note = String(localized: "Grok Build doesn't report its quota to other programs")
        let home = launch.environment["GROK_HOME"] ?? "\(NSHomeDirectory())/.grok"
        if let size = (try? FileManager.default.attributesOfItem(atPath: "\(home)/auth.json"))?[.size] as? Int, size > 0 {
            return AccountProbe(status: AccountStatus(loggedIn: true, note: note))
        }
        let p = LineProcess(executable: launch.executable, arguments: launch.prefixArgs + acp.args, cwd: NSHomeDirectory(), environment: launch.environment)
        let client = RPCClient(process: p, includeVersion: true)
        do { try client.start() } catch {
            return AccountProbe(status: AccountStatus(error: error.localizedDescription))
        }
        defer { client.terminate() }
        // Twenty seconds at most: stopping the process then fails the request still waiting.
        let timeout = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 20_000_000_000)
            client.terminate()
        }
        let answer = await client.request("initialize", [
            "protocolVersion": 1,
            "clientCapabilities": ["fs": ["readTextFile": false, "writeTextFile": false], "terminal": false],
            "clientInfo": ["name": "relevo", "title": "Relevo", "version": "1.0"],
        ])
        timeout.cancel()
        guard case .success(let value) = answer else {
            return AccountProbe(status: AccountStatus(note: note, error: String(localized: "Couldn't ask Grok Build whether it is signed in")))
        }
        return Self.authMethod(value as? JSONObject) != nil
            ? AccountProbe(status: AccountStatus(loggedIn: true, note: note))
            : AccountProbe(status: AccountStatus(loggedIn: false, error: String(localized: "Sign in to Grok Build")))
    }
}
