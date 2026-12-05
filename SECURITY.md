# Security

## Reporting a vulnerability

Please report security issues privately, not in a public issue.

1. Use GitHub's private reporting: the repository's **Security** tab › **Report a vulnerability**.
2. If that option isn't available to you, open an issue that says only that you have a security report, with
   no details, and a maintainer will set up a private channel with you.

Include what you found, how to reproduce it, the version (`Host/VERSION` for a host) and the
platform. You will get an acknowledgement within a few days, and credit in the release notes if you want it.

## Supported versions

Security fixes go into the latest release. Installed hosts offer the update on their own.

## Security model in brief

Relevo runs AI agents on your machine, so it is built around a few rules. More detail in
[Architecture](docs/architecture.md#safety).

- **No cloud service.** Clients connect straight to your host. Traffic is encrypted with TLS using a key shared
  at pairing; a device that wasn't paired can't complete the handshake.
- **No provider credentials.** Relevo starts each provider's official CLI, unmodified. You sign in to a Claude
  account in Claude Code's own flow, in a terminal on the host; Relevo doesn't see, store, relay or refresh
  credentials, sign-in codes or session tokens.
- **A guard for what can't be undone.** Mass deletions, destructive git commands, formatting disks and writes
  outside the project wait for a decision, whatever the permission mode.
- **Signed updates.** Hosts install only releases whose manifest has a valid ed25519 signature. The private key
  never leaves the publisher's machine, and the previous version is restored if the new one fails to start.
- **Local desktop page.** The desktop app's page is served only on `127.0.0.1`, behind a token, and its
  WebSocket checks the page's origin.

## What to keep in mind when running it

- A paired device can run agents with whatever permission mode you allow. Pair only devices you control, and
  unpair them from the host if one is lost.
- Agents run with your user's permissions. The guard reduces the damage a mistaken command can do; it is not a
  sandbox.
- To reach a host from outside your network, use a VPN. Don't expose the host's port to the internet.
