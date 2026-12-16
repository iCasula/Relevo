# Getting help

## Read first

- [README](README.md): what Relevo is, and how to try it in a minute with the echo agent, without any account.
- [Host guide](Host/README.md): installing, updating and configuring a host on Windows, Linux or macOS, the
  desktop app, and every `relevo-host` command.
- [Teams of agents](docs/teams.md): roles, the board, and how to keep a team moving.
- [Relevo Companion](docs/companion.md): pairing the iPhone app, notifications and the Live Activity.
- [Changelog](CHANGELOG.md): what changed in each release. If something behaves differently after an update, the
  reason is usually there.

## Something doesn't work

Open a [bug report](https://github.com/iCasula/Relevo/issues/new?template=bug_report.yml). It asks for what helps
most: the host's version (`relevo-host status`), where it happens, the agent involved and the relevant lines from
`relevo-host logs`. Remove anything private from the logs before you paste them.

Two things worth checking before you report:

- **The agent itself.** Relevo starts each provider's own CLI. If `claude`, `codex`, `agy` or `grok` fails the
  same way when you run it yourself in a terminal on the host, the problem is on the provider's side.
- **The version.** Fixes go into the latest release only. `relevo-host update` installs it.

## An idea or a question

Open a [feature request](https://github.com/iCasula/Relevo/issues/new?template=feature_request.yml), or a blank
issue for a question about how something works.

## A security issue

Don't open a public issue. See [SECURITY.md](SECURITY.md).

## What to expect

Relevo is maintained by one person in their spare time. Issues are read, and usually answered within a few days.
