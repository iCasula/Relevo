<div align="center">

<img src="Host/ui/icon.png" width="96" alt="Relevo icon">

# Relevo

**Share out and coordinate work among AI coding agents — on your own machines, with your own accounts.**

[![CI](https://github.com/iCasula/Relevo/actions/workflows/ci.yml/badge.svg)](https://github.com/iCasula/Relevo/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/iCasula/Relevo?label=release)](https://github.com/iCasula/Relevo/releases/latest)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20iOS-blue)
![Dependencies](https://img.shields.io/badge/host%20dependencies-none-brightgreen)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

<img src="docs/images/desktop-team.png" width="900" alt="The Relevo desktop app with a team of agents at work">

</div>

## What is Relevo?

*Relevo* is Spanish for "relay", as in a relay race. It is a tool for sharing out work among AI coding agents
and coordinating them. It runs the official command-line agents you already use (Claude Code, Codex,
Antigravity, Grok Build, OpenCode and others) on your own computer, and lets you follow and steer them from a desktop app or from
your iPhone.

- 👥 **Agents that work as a team.** An orchestrator hands out tasks to executors, a researcher and an auditor,
  checks the results and asks you only when it needs you.
- 🔁 **The right agent for each piece of work.** A thread can pass from one provider's agent to another's with a
  short brief of where things stand, so the work continues without repeating the whole conversation.
- 🔒 **Yours, end to end.** No cloud service in the middle. Relevo starts each provider's official CLI,
  unmodified, signed in by you, and your phone talks straight to your machine over an encrypted link.

Relevo is not a way around any provider's terms or limits. It runs **one subscription per provider** and never
handles your credentials. See [Responsible use](#responsible-use).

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
  core --> grok["Grok Build"]
  core --> opencode["OpenCode"]
  core --> more["ACP and API agents"]
```

1. A **host** runs on a machine of yours: a Windows PC, a Linux server that stays on, or a Mac.
2. The host starts each agent's **official CLI**, unmodified and signed in by you, and talks to it over stdin
   and stdout. It never sees or stores your credentials, and it doesn't call model APIs on its own.
3. You follow and steer the work from the **desktop app** or the **iPhone app**, which connect to the host over
   TLS with a key they share from pairing.

More detail in [Architecture](docs/architecture.md).

## Features

**Everyday work**

- Projects and threads with live transcripts, tools, permission requests and the agents' questions.
- Every subscription's limits always in view, and a suggestion of which subscription and model fits each task.
- Switch model or provider mid-thread. Each thread decides what happens when its provider's limit is reached:
  ask you, wait for the reset and carry on, or continue with a different provider or a pay-per-use API key.
- Git built in: what each turn changed, diffs, commits, worktrees per thread and pull requests.
- Token and cost statistics per thread, model and day.

**Teams of agents**

- Give a team a goal. The orchestrator plans milestones, hands out tasks and checks the results.
- A task board, decisions and a searchable log kept for the team, so its history doesn't fill anyone's context.
- Mix providers in one team (one subscription of each), and set a daily budget.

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
| Claude Code | Your own Claude subscription, signed in with Claude Code itself in a terminal on the host |
| Codex | Your own ChatGPT subscription, or an OpenAI API key (pay-per-use) |
| Antigravity (Gemini) | Your own Google account, signed in with Antigravity's CLI in a terminal on the host |
| Grok Build | Your own Grok plan, signed in with `grok login` in a terminal on the host, or a Grok API key (pay-per-use). See [Grok Build](#grok-build) |
| OpenCode | Your own OpenCode plan (OpenCode Go, for example), signed in with OpenCode's own sign-in in a terminal on the host. See [OpenCode](#opencode) |
| Anthropic-compatible APIs (DeepSeek, Anthropic API, others) | An API key, pay-per-use |
| ACP agents (Gemini CLI, DeepSeek Harness, any other) | Whatever the agent uses. Gemini CLI can also run on a Gemini API key from Google AI Studio (pay-per-use), in a folder of its own on the host, so your own Gemini CLI sign-in stays as it is |

One subscription per provider; API keys are pay-per-use and can be added next to it. The native Mac app also
supports Kimi Code and Z.ai. See [Relevo for Mac](docs/mac-app.md).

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

Download **`Install-Relevo.cmd`** from the [latest release](https://github.com/iCasula/Relevo/releases/latest)
and open it. It installs the host as a service and the desktop app, and offers to install Node.js if it's
missing.

### Linux

From a computer with this repository, over ssh:

```sh
Host/deploy/install.sh user@server /path/to/relevo-host /path/to/projects
```

Then on the server: `relevo-host login claude` (and `codex`, `grok`, `opencode`… for each provider you use) and
`relevo-host pair`.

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

## Responsible use

Relevo exists to share out and coordinate work. It is built so that using it stays within each provider's
terms, and it is not a way around their limits.

- **One subscription per provider.** A plan's limits are meant for one person's ordinary use. Relevo refuses a
  second subscription of the same provider and never spreads work over several accounts of one provider to add
  up their limits. If you need more capacity, use that provider's pay-per-use API with your own API key.
- **Official CLIs, unmodified.** Relevo starts each provider's own program as published. It doesn't patch it,
  remove any of its sign-in methods or reuse its credentials anywhere else.
- **Sign-in stays between you and the provider.** You sign in to a Claude account in Claude Code's own flow, and
  to Grok Build with `grok login` and to OpenCode with its own sign-in (`opencode acp --login`), in a terminal on your host. Relevo never sees, stores or relays credentials,
  sign-in codes or session tokens.
- **Limits are respected.** When a subscription reaches its limit, its agent waits for the reset, or the work
  continues with a different provider or a pay-per-use API key, whichever you chose.
- **For your own use.** Relevo runs on your machines with your own accounts. It doesn't resell or share access
  to any provider, and each person signs in with their own account.

You are responsible for following the terms of the services you connect, for example Anthropic's
[legal and compliance page for Claude Code](https://code.claude.com/docs/en/legal-and-compliance).

### Grok Build

Notes from SpaceXSI's [consumer terms](https://spacexsi.com/legal/terms-of-service) and
[Acceptable Use Policy](https://spacexsi.com/legal/acceptable-use-policy), which apply to a Grok plan:

- **Only through Grok Build's documented interface.** The policy forbids reaching the service through
  unauthorized automated means. Relevo talks only to the official `grok` CLI, over `grok agent stdio`, the
  interface Grok Build's documentation provides for other programs, with the `--no-auto-update` flag it asks
  automated clients to use. Relevo never calls grok.com or the Grok API itself.
- **Your account is yours alone.** The terms say you may not share your account credentials or make your account
  available to anyone else. Keep a host signed in to your Grok plan for your own use: don't pair other people's
  devices with it or let them drive its agents. For a team, each person signs in with their own plan, or you use
  the pay-per-use API.
- **Limits are Grok's to set.** Grok Build doesn't report its plan's usage to other programs, so Relevo can't show
  its limits ahead of time. When a turn reports the limit, the thread waits or moves on as you chose; Relevo never
  retries around it.
- **What you build is your responsibility.** The policy forbids using the service or its output to develop
  products that compete with SpaceXSI, and distilling its output. Relevo doesn't train on or collect any agent's
  output; what you do with Grok Build through it is subject to those rules as if you used Grok Build directly.
- **API keys follow the API's terms.** An account added with a Grok API key is pay-per-use and governed by the
  [enterprise terms](https://spacexsi.com/legal/terms-of-service-enterprise). The key stays on the host and is
  passed only to Grok Build.

Grok Bot, SpaceXSI's assistant for Slack and Teams, runs on its own cloud computer and has no local agent
interface, so Relevo doesn't drive it.

### OpenCode

- **Only through `opencode acp`.** Relevo starts the official `opencode` program and talks to it only over
  `opencode acp`, the Agent Client Protocol interface OpenCode documents for other programs: for its sessions, to
  check the account and to sign in. Relevo never calls OpenCode's or any model provider's API itself, and runs no
  other provider's CLI for it.
- **You sign in, in OpenCode's own flow.** `relevo-host login opencode` runs `opencode acp --login` in a terminal
  on the host, which starts OpenCode's own sign-in: you choose your plan and sign in on its page. The sign-in is kept in the account's own folder on
  the host, apart from the OpenCode you use yourself, and Relevo never reads it.
- **Limits are OpenCode's to set.** OpenCode Go has a 5-hour, a weekly and a monthly limit. OpenCode doesn't report
  them to other programs (Go's usage endpoint takes your API key, which Relevo never has), so Relevo can't show them
  ahead of time. When a turn reports the limit, the thread waits or moves on as you chose.
- **A plan covers you.** OpenCode Go and Go Plus cover the person who subscribes. Keep the host signed in to your
  plan for your own use.
- **Its models are OpenCode's.** Relevo lists the models OpenCode offers the account, with the effort levels each
  one has, and you choose one per thread or team member, for example a model from another family as the team's
  auditor.

## Good to know

- **Language.** The apps are in English and Spanish, following your system's language. The instructions agents
  give each other, and the tags they use to coordinate, are in Spanish; that is a protocol between agents, not
  text you need to read.
- **Not affiliated.** Relevo is an independent project. It is not built, endorsed or sponsored by Anthropic,
  OpenAI, Google, SpaceXSI, Anomaly or any other provider. Claude, Claude Code, Codex, ChatGPT, Gemini, Antigravity, Grok,
  Grok Build, OpenCode and the other names and logos belong to their owners and are used only to identify the services Relevo connects to.

## License

[MIT](LICENSE). Third-party material is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
