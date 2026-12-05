<div align="center">

<img src="Host/ui/icon.png" width="96" alt="Relevo icon">

# Relevo

**All your AI coding agents in one place — on your own machines, with your own subscriptions.**

[![CI](https://github.com/iCasula/Relevo/actions/workflows/ci.yml/badge.svg)](https://github.com/iCasula/Relevo/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/iCasula/Relevo?label=release)](https://github.com/iCasula/Relevo/releases/latest)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20iOS-blue)
![Dependencies](https://img.shields.io/badge/host%20dependencies-none-brightgreen)

<img src="docs/images/desktop-team.png" width="900" alt="The Relevo desktop app with a team of agents at work">

</div>

## What is Relevo?

*Relevo* is Spanish for "relay", as in a relay race. It runs the official command-line agents you already pay
for (Claude Code, Codex, Antigravity and others) on your own computer, and lets you drive them from a desktop
app or from your iPhone.

- 🔁 **Never lose context.** When one subscription hits its limit, another agent picks up the work with a short
  brief of where things stand.
- 👥 **Agents that work as a team.** An orchestrator hands out tasks to executors, a researcher and an auditor,
  and asks you only when it needs you.
- 🔒 **Yours, end to end.** No cloud service in the middle. Relevo drives each provider's official CLI with your
  own sign-in, and your phone talks straight to your machine over an encrypted link.

## How it works

```mermaid
flowchart LR
  phone["📱 iPhone app"] <--> core
  desktop["🖥️ Desktop app"] <--> core
  subgraph host["Relevo host — your machine"]
    core["Threads · teams · handoffs · limits · guard"]
  end
  core --> claude["Claude Code"]
  core --> codex["Codex"]
  core --> agy["Antigravity"]
  core --> more["ACP and API agents"]
```

1. A **host** runs on a machine of yours: a Windows PC, a Linux server that stays on, or a Mac.
2. The host starts each agent's **official CLI**, signed in with your account, and talks to it over stdin and
   stdout. It never stores provider tokens or calls model APIs on its own.
3. You follow and steer the work from the **desktop app** or the **iPhone app**, which connect to the host over
   TLS with a key they share from pairing.

More detail in [Architecture](docs/architecture.md).

## Features

**Everyday work**

- Projects and threads with live transcripts, tools, permission requests and the agents' questions.
- Every subscription's limits always in view, and a suggestion of which subscription and model fits each task.
- Switch model or provider mid-thread. Each thread decides what happens when its quota runs out: ask you, move
  to another subscription, or wait for the reset and carry on.
- Git built in: what each turn changed, diffs, commits, worktrees per thread and pull requests.
- Token and cost statistics per thread, model and day.

**Teams of agents**

- Give a team a goal. The orchestrator plans milestones, hands out tasks and checks the results.
- A task board, decisions and a searchable log kept for the team, so its history doesn't fill anyone's context.
- Mix providers in one team, and set a daily budget.

<img src="docs/images/desktop-board.png" width="900" alt="A team's task board">

**Safety**

- A guard holds what can't be undone (mass deletions, destructive git commands, writes outside the project),
  whatever the permission mode.
- Updates are installed only from signed releases, and wait until no agent is working before restarting.

**Away from your desk**

- A native iPhone app with push notifications and a Live Activity that shows who needs you.
- You choose what notifies you: by default, only a request for you, a pending permission, or a stopped team.

## Supported agents

| Agent | Sign-in |
|---|---|
| Claude Code (Pro, Max, Team) | Your Claude account |
| Codex (ChatGPT Plus, Pro) | Your ChatGPT account, or an OpenAI API key |
| Antigravity (Gemini) | Your Google account |
| Anthropic-compatible APIs (DeepSeek, Anthropic API, others) | An API key, pay-per-use |
| ACP agents (Gemini CLI, DeepSeek Harness, any other) | Whatever the agent uses |

The native Mac app also supports Kimi Code and Z.ai. See [Relevo for Mac](docs/mac-app.md).

## Get started

### Try it in a minute

No installation and no accounts: an echo agent stands in for the real ones. You need Node 22 or newer.

```sh
git clone https://github.com/iCasula/Relevo.git && cd Relevo
export RELEVO_FAKE_AGENT=1 RELEVO_HOST_DATA=/tmp/relevo-demo RELEVO_PORT=47840 RELEVO_UI_PORT=47841
node Host/relevo-host.mjs serve &
node Host/relevo-host.mjs app --url   # open the link it prints in your browser
```

### Windows

Download **`Instalar-Relevo.cmd`** from the [latest release](https://github.com/iCasula/Relevo/releases/latest)
and open it. It installs the host as a service and the desktop app, and offers to install Node.js if it's
missing.

### Linux

From a computer with this repository, over ssh:

```sh
Host/deploy/install.sh user@server /path/to/relevo-host /path/to/projects
```

Then on the server: `relevo-host login claude`, `relevo-host login codex` and `relevo-host pair`.

### macOS

- **Relevo for Mac**, the native app that runs agents on your Mac: `./scripts/build-app.sh` (macOS 15 or later,
  Xcode).
- **Relevo Hosts**, a menu-bar app to manage hosts on other machines: `Host/deploy/install-mac-desktop.sh`.

### iPhone

Build the app from [`Companion/`](docs/companion.md) with Xcode, then scan the pairing code your host shows.

Full instructions, settings and commands are in the [host guide](Host/README.md).

## Documentation

| | |
|---|---|
| [Host guide](Host/README.md) | Install, update, configure and run the host and the desktop app |
| [Teams of agents](docs/teams.md) | Roles, how agents coordinate, the board, permissions |
| [Architecture](docs/architecture.md) | The pieces, the protocol, how agents are driven, safety |
| [Relevo for Mac](docs/mac-app.md) | The native Mac app in depth |
| [Relevo Companion](docs/companion.md) | The iPhone app: pairing, notifications, Live Activity |
| [Contributing](CONTRIBUTING.md) | Build, test and release |
| [Security](SECURITY.md) | The security model and how to report a vulnerability |
| [Changelog](CHANGELOG.md) | What changed in each release |

## Repository layout

```
Host/          The host and the desktop app (Node, no dependencies)
  lib/         Agents, teams, handoffs, guard, git, transport, updates
  ui/          The desktop app's page (plain HTML, CSS and JavaScript)
  deploy/      Installers and the release tool
  test/        Tests (node --test)
Sources/       The native macOS apps (Swift): Relevo and Relevo Hosts
Companion/     The iPhone app (Swift, XcodeGen)
Shared/        RelevoProtocol: wire models and transport shared by the Apple apps
scripts/       Build scripts for the macOS apps
docs/          Documentation
```

## Development

```sh
node --test 'Host/test/*.test.mjs'   # host tests
swift build                           # macOS apps
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow.

## Good to know

- **Language.** The apps' interface and the instructions agents give each other are currently in Spanish. The
  code, comments and documentation are in English.
- **Your subscriptions, your terms.** Relevo is designed for switching between providers, not for stacking
  several accounts of the same provider to get around limits. Use each provider within its terms of service.
- **Not affiliated.** Relevo is an independent project. Claude, Codex, ChatGPT, Gemini, Antigravity and the
  other names and logos belong to their owners.
