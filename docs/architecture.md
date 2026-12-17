# Architecture

Relevo is a small set of programs that all speak one protocol. Agents run on a **host** (your own machine);
**clients** (the desktop app, the iPhone app) show what the hosts are doing and send them your messages.

```mermaid
flowchart LR
  subgraph clients["Clients"]
    phone["Relevo Companion<br/>iPhone"]
    desktop["Desktop app<br/>Windows · macOS · any browser"]
  end
  subgraph host["Host — your machine"]
    core["Threads · teams · handoffs<br/>limits · guard · git"]
  end
  subgraph agents["Official CLIs, your own logins"]
    claude["Claude Code"]
    codex["Codex"]
    agy["Antigravity"]
    grok["Grok Build"]
    other["ACP and API agents"]
  end
  phone <-- "TLS-PSK + WebSocket" --> core
  desktop <-- "TLS-PSK + WebSocket" --> core
  core --> claude
  core --> codex
  core --> agy
  core --> other
```

## The pieces

| Piece | Where | What it is |
|---|---|---|
| **Relevo host** | [`Host/`](../Host/README.md) | A Node program with no dependencies. Runs the agents, keeps threads and teams, enforces the guard, reads limits, and serves clients. Runs as a service on Windows, Linux and macOS. |
| **Desktop app** | `Host/ui/` | Plain HTML, CSS and JavaScript modules served by the host on `127.0.0.1`. One window drives every paired host. |
| **Relevo Hosts** | `Sources/RelevoHosts/` | A native macOS menu-bar shell around the desktop app, to manage hosts on other machines from a Mac. |
| **Relevo for Mac** | [`Sources/Relevo/`](mac-app.md) | The native macOS app (SwiftUI). It runs agents on the Mac itself and serves the iPhone with the same protocol. |
| **Relevo Companion** | [`Companion/`](companion.md) | The native iPhone app, with Live Activities and push notifications. |
| **RelevoProtocol** | `Shared/RelevoProtocol/` | Swift package with the wire models, messages and transport shared by the Apple apps. The host follows the same JSON shapes. |

## One protocol

Every client talks to every host the same way, so the engine, the protocol and the client code are the same on
all platforms.

- **Pairing.** A host generates a 256-bit secret and shows it as a pairing link (or QR code). A client stores
  it once.
- **Transport.** TLS 1.2 with a pre-shared key derived from that secret, and WebSocket framing for JSON
  messages. Only a paired client can complete the handshake, and all traffic is encrypted. The host implements
  both in a few hundred lines (`Host/lib/transport.mjs`); the Apple apps use Network.framework.
- **State.** A host sends a snapshot of its projects, threads, accounts and teams, and then only changes:
  patches for the snapshot and for the transcript of the thread a client is viewing.
- **No relay server.** Clients connect straight to the host over your network or your VPN.

The desktop app is itself a client: the host's local service connects to every paired host (itself included) as
an iPhone would and relays their state to the page (`Host/lib/remote.mjs`).

## How agents are driven

Relevo doesn't store provider tokens or call model APIs on its own. It starts each provider's **official
command-line agent**, signed in with your own account, and talks to it over stdin and stdout.

| Agent | How Relevo runs it | Adapter |
|---|---|---|
| Claude Code | `claude -p --input-format stream-json --output-format stream-json`, with permission prompts over stdio | `Host/lib/claude.mjs`, `ClaudeAgent.swift` |
| Codex | `codex app-server` (JSON-RPC over stdio) | `Host/lib/codex.mjs`, `CodexAgent.swift` |
| Antigravity (Gemini) | `agy -p … --output-format stream-json --conversation <id>`, one process per turn | `Host/lib/antigravity.mjs`, `AntigravityAgent.swift` |
| Grok Build | `grok --no-auto-update agent stdio`: ACP, with an `authenticate` call (the sign-in cached by `grok login`, or an API key) before each session | `Host/lib/grok.mjs` + `acp.mjs`, `GrokProvider.swift` + `ACPAgent.swift` |
| ACP agents (Gemini CLI, DeepSeek Harness, any other) | Agent Client Protocol, JSON-RPC 2.0 over stdio | `Host/lib/acp.mjs`, `ACPAgent.swift` |
| Anthropic-compatible APIs (DeepSeek, Anthropic API, any URL) | Claude Code pointed at that API, with your key | `Host/lib/accounts.mjs` |

All adapters emit the same events (text, tool calls, permission requests, questions, usage, limits), so the rest
of the host treats every agent alike.

### Why `claude -p`?

`-p` is Claude Code's non-interactive ("print") mode, the one meant to be driven by another program. With
`--input-format stream-json --output-format stream-json` it stops being a one-shot command and becomes a
two-way JSON channel: Relevo keeps one process alive per thread and uses it to send messages, receive streamed
replies and tool calls, answer permission requests (`--permission-prompt-tool stdio`), change model, interrupt a
turn and read usage. `--resume` continues the same conversation after the process is closed.

The alternatives don't fit:

- The **interactive terminal UI** is drawn for a person and can't be driven reliably by a program.
- Calling the **model API directly** would need API keys and pay-per-use billing instead of your subscription,
  and providers restrict using a subscription's sign-in outside their own clients.
- The **Agent SDK** wraps this same protocol but would add a dependency; the host is plain Node with none, and
  the Mac app is Swift.

A second, simpler use: thread titles and commit messages come from a one-shot `claude -p --model haiku`
(`Host/lib/quick.mjs`).

One thing to watch: Claude Code's documentation says that `--bare` will become the default for `-p` in a future
release, and bare mode doesn't use a subscription sign-in. Relevo will have to follow that change when it
arrives.

## Threads and handoffs

- A **project** is a folder. A **thread** is a conversation in a project, optionally in its own git worktree.
- A thread is made of **segments**: stretches handled by one subscription and model. Switching model inside the
  same provider keeps the native session; switching provider is a **handoff**.
- A handoff is a **brief, not the transcript**: the goal, the plan, the git state, what each turn did (files
  touched and commands run, never their contents) and the latest exchange, a few thousand tokens however long
  the thread is. The whole conversation is saved to a file in the project for the new agent to read only if it
  needs a detail (`Host/lib/handoff.mjs`).
- Each thread says what to do **when its quota runs out**: ask you, move to the subscription with most quota
  left, move to given ones in order, or wait for the reset and carry on.
- Long sessions **compact or renew themselves**. An agent whose CLI has its own compaction (Claude Code's
  `/compact`, Codex's `thread/compact/start`, Antigravity's `/compact`) runs it in place: no note turn and nothing
  handed over. It counts only when the CLI says it compacted (Claude Code's compact boundary, an Antigravity
  checkpoint): an agy that hands `/compact` to the model as a message gets an answer and compacts nothing, and then
  no session on that subscription asks again until the host restarts. Otherwise, or if the context is still too
  big right after one, the agent writes its own handoff
  note and continues in a fresh session, whose trace file holds only the session that ended and names the one
  before. With `renewIdle` on, an idle agent does it shortly before its provider's prompt cache expires (five
  minutes; an hour for Claude Code with a subscription). A team member does it too when it gets a new task once
  its last one is done, with 60 k tokens of context or more (see [teams](teams.md)). After a compaction Relevo
  starts, a team member's next message brings the team's instructions again: the summary may not keep them. The
  window a session is measured against is what its agent reports, never past what an Anthropic-compatible server
  of your own gives a request (llama.cpp tells it in `/props`, vLLM in `/v1/models`): Claude Code reports 1M for a
  model it doesn't know.
- **A clean session** («Start a new session», or a model chosen «in a new session») starts over with nothing
  handed over: no note, no summary, no trace. What was said stays in the thread for you, and no agent is told of
  it again.
- Relevo's messages to Antigravity go as text even when they start with a slash (`--disable-slash-commands`), and
  agy runs as Relevo's own agent, without the tools a coding agent here doesn't use (a browser driven pixel by
  pixel, image generation, the plugin marketplace), so each model call carries about 5 k tokens fewer.
  `RELEVO_AGY_ALL_TOOLS=1` in the host's environment keeps agy's default agent.
- One agy at a time per thread. Two on a conversation answer the same thing with the same step numbers, and their
  replies would land in one message, spliced. In a mode that asks, a step agy was denied and you allow runs again in
  a turn of its own, after the one running if there is one. Of a turn that was cut, nothing said once the next one
  has started counts: not its text, not its team orders. The Mac app's own adapter keeps the same rule, and a new
  turn there also waits for the last agy to exit.

## Teams

Several agents on one project, coordinated by an orchestrator agent that hands out tasks. See
[Teams of agents](teams.md).

## Staying within providers' terms

Relevo shares out and coordinates work. It is designed so that it can't be used to get around a provider's
limits or to handle its credentials:

- **One subscription per provider.** `isSubscription` in `Host/lib/accounts.mjs` says which accounts sign in
  with a plan. The host refuses to add or sign in a second one of the same provider, and never starts a turn on
  one or moves work to one (`_extraSubscription` in `Host/lib/host.mjs`). Pay-per-use API keys don't count.
- **Unmodified official CLIs.** Each agent is the provider's own program, started as published.
- **Sign-in outside Relevo.** A Claude account signs in only in Claude Code's own flow, in a terminal on the
  host (`relevo-host login claude`). Nothing typed in an app is passed to a CLI's sign-in, and Relevo doesn't
  read, store or refresh any provider's credentials.
- **Limits are respected.** A thread that reaches a limit waits, or continues with a different provider or an
  API key. It is never moved to another subscription of the same provider.

## Safety

- **The guard** (`Host/lib/guard.mjs`) applies whatever the permission mode. Ordinary work inside the project
  runs without asking; what can't be undone waits for a decision: recursive or mass deletions, git commands
  that throw work away, formatting disks, and deleting, moving or writing outside the project folder.
- **The guard inside Antigravity** (`Host/lib/agyguard.mjs`). A headless agy can't ask, and what it reports of an
  action it denied is only its kind, not the command. So under the guard each run adds a folder of Relevo's to its
  workspace (`--add-dir <home>/.gemini/config/relevo-guard`) whose `PreToolUse` hook passes every tool call to the
  host, over a local socket (a named pipe on Windows) with a key for that run, and waits for the answer: go ahead,
  for that call alone; denied, with the reason the agent reads before it goes on; or agy's own check, in the modes
  that ask. `--dangerously-skip-permissions` isn't used. If the script can't reach the host it denies, and if it
  can't start, agy's own check denies. The user's `hooks.json` isn't touched, and their own agy sessions don't run
  it. An agy that doesn't run the hook goes on the old way: the guard judges the action it denied and, if that goes
  ahead, the rest of that turn runs unchecked; the thread says so, once. Each tool call waits for a short Node
  process to start. What a command does once it runs (a script that deletes) is beyond the guard, as with any agent.
  This is the host's: the Mac app's own agy sessions don't have it.
- **Isolated sign-ins.** Each subscription can use its own configuration folder (`CLAUDE_CONFIG_DIR`,
  `CODEX_HOME`), separate from the CLI you use outside Relevo.
- **Signed updates.** Hosts install only releases whose manifest carries a valid ed25519 signature; the private
  key never leaves the publisher's machine. The previous version is kept and restored if the new one fails to
  start.
- **Local desktop page.** The desktop app's page is served only on `127.0.0.1`, behind a token traded for a
  cookie, and its WebSocket checks the page's origin.
- **Secrets stay on the host.** API keys and the APNs key are stored on the host that uses them, not in the
  clients.

See [SECURITY.md](../SECURITY.md) for how to report a vulnerability.

## Code map

Host (`Host/lib/`):

| Module | Role |
|---|---|
| `host.mjs` | Projects, threads, agents and settings; the protocol's server side |
| `team.mjs`, `ledger.mjs` | Teams, their orders, board, milestones, decisions and log (SQLite) |
| `claude.mjs`, `codex.mjs`, `antigravity.mjs`, `acp.mjs`, `grok.mjs`, `gemini.mjs` | Agent adapters |
| `accounts.mjs`, `login.mjs` | Subscriptions and signing in from a client |
| `handoff.mjs` | The brief an agent receives when a thread changes provider |
| `guard.mjs` | What an agent may do on its own and what waits for a decision |
| `agyguard.mjs` | The guard inside Antigravity: the hook that asks the host before each action |
| `run.mjs` | Commands Relevo runs itself for a team: the orchestrator's `ejecutar` and a task's check |
| `gitops.mjs` | Changes, diffs, commits, worktrees, per-turn snapshots |
| `transport.mjs`, `remote.mjs`, `ui-server.mjs` | TLS-PSK and WebSocket, the desktop gateway, the local page |
| `apns.mjs`, `liveactivity.mjs`, `statusline.mjs` | Push notifications and the iPhone Live Activity |
| `updater.mjs`, `platform.mjs` | Signed updates; what differs between Linux, macOS and Windows |
| `usage.mjs`, `quick.mjs`, `files.mjs` | Token statistics, one-off completions, folders and images |

Desktop page (`Host/ui/`): `app.mjs` (main window), `sheets.mjs` (settings, usage, diffs, board), `core.mjs`
and `state.mjs` (connection and shared state), `kit.mjs` (menus, popovers, sheets), `markdown.mjs`.

Mac app (`Sources/Relevo/`): `Agents/` (protocol adapters), `Providers/` (one file per provider), `Store/`
(app state, handoffs, trace, suggestions), `Usage/`, `Workspace/` (worktrees, diffs, PR watcher), `Companion/`
(server for the iPhone, MCP server), `Views/`.
