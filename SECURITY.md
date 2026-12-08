# Security

## Report a problem

Open a private security advisory on GitHub (Security > Report a vulnerability) in
`airstack/airstack`. Do not open a public issue for a security problem.

## What airstack protects

| Area | Protection | Details |
|---|---|---|
| Fleet secrets on your computer | encrypted at rest (age), per value | [docs/SECRETS.md](docs/SECRETS.md) |
| Secrets in output | never printed, except one value on request (`airstack secrets get`); diffs and config reads are redacted | `airstack pull`, `machine config read` |
| Committed files | `airstack doctor` checks that no secret value is in a git-tracked file | |
| Login access on machines | SSH keys only; a console (KVM) login for emergencies; `su` limited; changes have a rollback timer | [docs/ACCESS.md](docs/ACCESS.md) |
| Public routes | every Cloudflare tunnel hostname must be behind Cloudflare Access (deploy and every 15 min) | [docs/HOST-SECURITY.md](docs/HOST-SECURITY.md) |
| Machine drift | a daily check of firewall, SSH, accounts, keys, sudoers, services, outbound connections | [docs/HOST-SECURITY.md](docs/HOST-SECURITY.md) |
| Image versions | set in the fleet config; floating tags warn | [docs/cli/fleet.md](docs/cli/fleet.md) |

## Secrets at rest: what it does NOT protect

The encryption protects the secrets files **at rest only**:

- **It protects:** a copied or leaked fleet repo, backups, cloud sync, an accidental commit of
  `.airstack/`, tools that read files but cannot unlock, a screen share.
- **It does not protect against anyone who can run airstack with the key unlocked.** `airstack ssh`
  and `deploy` give root on the machines.
- **It does not protect secrets on the machines.** Most of them sit unencrypted there, because
  services need them (env files, config files).
- **It does not protect against a process running as you while unlock needs no prompt** (a key file,
  a Keychain item set to "always allow", `AIRSTACK_SECRETS_KEY`). Only a per-use prompt (a password
  manager `keyCommand` with Touch ID, or the passphrase prompt) keeps a human in the loop for every
  unlock.

So the unlock source you choose is the security setting. See
[docs/SECRETS.md, "Where the key lives"](docs/SECRETS.md#where-the-key-lives).

## What airstack trusts

- Fleet plugins and templates are code: loading a fleet runs them. Review them like code.
- The provider account (console, rescue mode, guest agent) controls the machine. Use two-factor
  login there.
- Runtime dependencies are bundled into the release binary at build time.
