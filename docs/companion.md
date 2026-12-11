# Relevo Companion (iPhone)

`Companion/` is a native iOS app (SwiftUI, iOS 26, MVVM) to follow and drive your agents from your iPhone:
threads by project with live transcripts, permission requests with big Allow/Deny buttons, the composer with
subscription · model · reasoning · permission pickers, "Relevo suggests" (which Settings can turn off), one-tap
handoffs when a limit is hit, teams and their board, and every subscription's limits. A team can be edited from the
phone (goal, each agent's name, subscription, model, reasoning and instructions, who is in it, budget, guardrail and
who decides permissions), and **Reorder** puts a project's threads in your own order, the same on every client.

The app follows the iPhone's language (English or Spanish); menu and button names below are the English ones.

## How it connects

Nothing goes through a third-party server. The phone talks straight to your machine.

- **Pairing.** The host (the Mac app, or a [Relevo host](../Host/README.md) on Windows or Linux) generates a
  256-bit secret and shows it as a QR code or a `relevocompanion://pair?...` link. Scan it with the iPhone
  Camera, or paste the link in the app; the secret is stored in the iPhone Keychain. On the Mac,
  **Unpair iPhones…** regenerates the secret and unpairs every phone.
- **Transport.** TLS 1.2 with a pre-shared key derived from that secret (HMAC-SHA256), so only a paired device
  can complete the handshake and all traffic is encrypted, with WebSocket framing for JSON messages
  (Network.framework on the Apple side).
- **Discovery.** The Mac advertises a Bonjour service (`_relevo._tcp`, default port 47820) only when
  **Settings › iPhone › Allow controlling Relevo from the iPhone** is on (off by default: from the phone you can
  run agents with full access). Hosts on Windows and Linux are reached through the addresses in the pairing
  link.
- **Away from home.** Use a VPN that reaches your machine's network (WireGuard, Tailscale…). The host puts its
  addresses in the pairing link and sends them again on every connection, and the iPhone tries Bonjour and every
  known address at once. Set another address only if your VPN uses a different one: Settings › iPhone (Mac) or
  Settings › Away from home (iPhone).
- **Several hosts.** The iPhone keeps every paired host and uses one at a time: switch from the server button in
  Threads or from Settings › Hosts, and add one with "Add another host".

## Notifications

- **Push.** A host with your own APNs key sends a notification when something waits for you and the app isn't
  open. Tapping it opens that thread. A thread's new notification replaces its previous one instead of piling
  up.
- **Without an APNs key.** The app makes the notifications itself while it is connected: open, a few seconds
  after you leave it, and when iOS wakes it in the background.
- **You choose what notifies you**, per host, in Settings › Notifications. On by default: the orchestrator asks you
  for something, an agent needs your permission or an answer, and the team has stopped. Off by default:
  milestones reached, periodic audits and an orchestrator turn that was cut short.

## Live Activity

The Lock Screen and Dynamic Island show the thread that matters most (needs you › hit a limit › working › just
finished), with **Allow / Deny** buttons that answer a permission request without opening the app (a
`LiveActivityIntent` that sends the answer to the host over a one-off connection). A team shows as one activity,
from its orchestrator. Tapping it opens the thread (`relevocompanion://thread/<id>`).

- The host computes the state and sends it over the connection while the app is open.
- With the app closed, iOS suspends it, so the host sends ActivityKit **push notifications itself**: a provider
  token JWT (ES256) signed with your own APNs key, HTTP/2 to APNs. It can also **start** the activity remotely
  (push-to-start) when an agent starts working or needs you. Minor updates are throttled; "needs you", limits
  and finished turns go out at once with an alert.
- Setup: create an APNs key at developer.apple.com › Keys (Apple Push Notifications service), then enter the
  Team ID and Key ID and choose the `.p8` file for each host: in the desktop app's Settings for a Relevo host, or
  in Relevo for Mac › Settings › iPhone › Live Activities. The key stays on that host. The iPhone registers its
  push tokens and bundle id automatically.

## Tools

The toolbar button (⌥⌘T on the Mac) shows or hides the commands and tools the agent runs: hidden, each run of
them folds into one row ("4 actions · Read, Edit, Bash", with failures marked) that expands on tap. Hidden by
default on the iPhone, shown on the Mac.

## Code layout

- `Shared/RelevoProtocol/`: Swift package used by the Mac and iPhone apps. `RelevoMarkdown` is the Markdown
  renderer both clients share (headings, nested/numbered/task lists, quotes, fenced code with copy, GFM tables
  with alignment), so replies look the same on both. `RelevoProtocol` holds the transfer models
  (`RemoteAccount`, `RemoteThread`, `RemoteItem`…), messages (`ClientMessage` / `ServerMessage`), the pairing
  link and the transport (`CompanionTransport`, `MessageChannel`).
- `Sources/Relevo/Companion/` (Mac): `CompanionServer` (listener + one `CompanionPeer` per phone),
  `CompanionMapper` (Mac models → transfer objects) and `CompanionCredentials`. Each peer observes the app state
  with `withObservationTracking` and sends the snapshot when it changes, plus the transcript of the thread the
  phone is viewing as **patches** (only new or changed items).
- `Companion/RelevoCompanion/` (iPhone): `Services/CompanionClient` (connection, reconnection with backoff,
  state), `ViewModels/` (one `@Observable` view model per screen) and `Views/` (SwiftUI, Liquid Glass, SF
  Symbols, Dynamic Type).

## Build

The Xcode project is generated with [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`).
Put your team (and, if you want, another bundle id) in `Companion/Config/Local.xcconfig`, which is not committed:

```sh
printf 'DEVELOPMENT_TEAM = ABCDE12345\n' > Companion/Config/Local.xcconfig
cd Companion && xcodegen generate && open RelevoCompanion.xcodeproj   # run on your iPhone
```

Debug builds accept `-pairURL <link>`, `-tab limits|settings` and `-openThread <uuid>` launch arguments for
simulator testing.

Headless checks of the Mac side: `--selftest companion` (pairs, connects over Bonjour + TLS-PSK, checks a wrong
key is rejected and that a command comes back as a patch) and `--selftest serve [port] [seconds]` (only the
server with in-memory credentials, prints a pairing link for the simulator).
