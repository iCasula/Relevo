# Contributing to Relevo

Thanks for your interest in Relevo. This page covers how the repository is organised, how to build and test
each part, and what a change needs before it is merged.

## Ground rules

- **English** for code, comments, documentation, commit messages and pull requests.
- **No new dependencies in the host.** `Host/` is plain Node with nothing to install, on purpose. If a change
  seems to need a package, open an issue first.
- **Never commit secrets or personal data**: API keys, tokens, signing keys, real names, real paths or
  transcripts of real sessions. Tests and screenshots use made-up examples.
- **Behaviour first.** Say what changes for the person using Relevo, in the commit message and in the pull
  request.
- **Stay within providers' terms.** Relevo shares out and coordinates work. No change may let it run more than
  one subscription of a provider, handle a provider's credentials or sign-in codes, modify a provider's CLI, or
  otherwise get around a provider's limits. See [Responsible use](README.md#responsible-use).

## Repository layout

| Path | What | Language |
|---|---|---|
| `Host/` | The host and the desktop app | JavaScript (Node 22+, ES modules) |
| `Sources/Relevo/` | Relevo for Mac | Swift, SwiftUI |
| `Sources/RelevoHosts/` | Relevo Hosts, the menu-bar shell | Swift |
| `Companion/` | The iPhone app and its widgets | Swift, SwiftUI |
| `Shared/RelevoProtocol/` | Wire models and transport shared by the Apple apps | Swift |
| `scripts/`, `Host/deploy/` | Build scripts, installers, the release tool | Shell, PowerShell, JavaScript |
| `docs/` | Documentation | Markdown |

See [Architecture](docs/architecture.md) for how the pieces fit together.

## Build and test

### Host and desktop app

Requires Node 22 or newer. Nothing to install.

```sh
node --test 'Host/test/*.test.mjs'                                  # all tests (about a minute and a half)
node --test Host/test/guard.test.mjs                                # one file
for f in Host/relevo-host.mjs Host/lib/*.mjs Host/ui/*.mjs; do node --check "$f"; done   # syntax check
```

To try a change by hand, run a host with the echo agent, which needs no accounts:

```sh
export RELEVO_FAKE_AGENT=1 RELEVO_HOST_DATA=/tmp/relevo-demo RELEVO_PORT=47840 RELEVO_UI_PORT=47841
node Host/relevo-host.mjs serve &
node Host/relevo-host.mjs app --url
```

The echo agent repeats each message. It asks for a permission when the message says "permiso", asks a question
when it starts with "pregunta", and runs out of quota when it starts with "agota la cuota".

### macOS apps

Requires macOS 15 or later and Xcode with Swift 5.10 or later.

```sh
swift build                    # Relevo and Relevo Hosts
./scripts/build-app.sh         # release build of Relevo.app, installed in ~/Applications
.build/debug/Relevo --selftest companion     # one of the headless self-tests; see docs/mac-app.md
```

Use `RELEVO_DATA_DIR=/tmp/x` to keep your real data untouched while testing.

### iPhone app

Requires Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen).

```sh
printf 'DEVELOPMENT_TEAM = ABCDE12345\n' > Companion/Config/Local.xcconfig   # your team; not committed
cd Companion && xcodegen generate && open RelevoCompanion.xcodeproj
```

## Making a change

1. Open an issue for anything larger than a small fix, so the approach can be agreed first.
2. Create a branch from `main`.
3. Keep the change focused. Add or update tests in `Host/test/` for host behaviour.
4. Run the tests and, if you touched Swift, `swift build`.
5. Open a pull request and fill in the template.

### Changes to the protocol

The host, the Mac app and the iPhone app share one protocol, and people run different versions of each. A
protocol change must keep older clients and hosts working:

- Add fields as optional, and decode unknown values without failing.
- Announce a new capability as a host feature (`HOST_FEATURES` in `Host/lib/host.mjs`) and have clients check
  for it before using it.
- Update `Shared/RelevoProtocol` and the host together.

### Coding style

- Follow the style of the file you are editing. An [`.editorconfig`](.editorconfig) covers the basics.
- Comments say why, or what a reader can't see from the code. They are written in English.
- Text shown to people is written in English in the code and translated to Spanish in a dictionary: `t()` in
  `Host/ui` and `Host/lib` (dictionaries `i18n-es*.mjs`), `String(localized:)` and SwiftUI literals in the Swift
  apps (`es.lproj/Localizable.strings`). Add the Spanish for every new text. Instructions for AI agents and
  protocol words (`<relevo:…>` tags, `ESTADO:`, stored states) are not interface text: leave them as they are.

## Commit messages

Write them in English, as one sentence (or a short paragraph) that says what changes for the person using
Relevo:

> A team's requests to you are numbered and pinned at the top of the chat until you answer them.

No co-author trailers or tool attributions.

## Releasing

Only maintainers publish releases. Hosts install a release only when it carries a valid signature, and the
signing key never leaves the publisher's machine.

1. Bump `Host/VERSION` and commit.
2. Tag and push: `git tag vX.Y.Z && git push origin main vX.Y.Z`.
3. Wait for the `Release` workflow: it runs the tests and publishes the archive, the manifest and the
   installers.
4. Sign it: `node Host/deploy/release.mjs sign vX.Y.Z`. This checks the published files against your local tag
   and uploads `manifest.sig`. Until then, installed hosts don't see the release.
5. Add the release to [`CHANGELOG.md`](CHANGELOG.md).

## Reporting security issues

Please don't open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
