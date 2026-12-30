# Changelog

All notable changes to airstack. Versions follow [semantic versioning](https://semver.org).

## Unreleased

- New built-in plugin `airstack/cleanup` ([docs/CLEANUP.md](docs/CLEANUP.md)): one schedule per machine
  for your own cleanup commands. Each task has a `user` (never root), a `dir` and a command.
  `when.disk.freeBelow: 90GB` runs it only when the disk is low. Failed tasks show in alerts and the
  daily report.
- `airstack/pmg` checks find `runuser` under Ubuntu's cron, which has no `/usr/sbin` in `PATH`.
- `host_alerter`: an alert that Telegram did not accept is now sent again on the next run. Before, the
  alerter saved the alert as sent first, so a failed alert was lost. A full disk no longer stops the
  run before the alert goes out. While the disk is full, the alert can come again every 15 minutes.
- `host.mail: off` stops and masks the mail server (Postfix, Exim, Sendmail) and blocks port 25 in
  and out. `--install` applies it (new step `mail`); for an existing machine run
  `airstack deploy <machine> --install --step mail`. Not set: airstack does not touch mail. The
  machine template sets `off`.
- `airstack fleet link <from>[:<user>] <to>[:<user>] [--apply]` lets a dev user on one machine log
  in over SSH as a dev user on another, over the tailnet. It makes the key on `<from>`, adds it to
  `host.ssh.authorizedKeys` of `<to>`, applies it, writes the ssh alias and tests the login.
- `airstack init` writes real versions in the machine template: cloudflared 2026.12.2, CLIProxyAPI
  v8.1.40, usage-server 0.1.9. Before, it wrote `<version>`. The examples and docs use the same
  versions. Machines that exist do not change: the plugins still have no version default.
- `host_cleanup`: the daily run now waits for a running `/tmp` guard (`CLEANUP_LOCK_WAIT`, 900
  seconds). Before, it skipped the whole day when both started at 4:00.
- The daily report's fix for low disk space looks 4 folders deep, so it shows worktrees and logs
  in home folders.
- `host_alerter`: `SWAP_ACTIVITY_MB` (off by default) alerts when the machine moves more than that
  many MB per minute to or from swap (memory is short now). The daily report shows swap use and
  swap activity. `LOAD_ALERTS: "false"` turns off the load-average alert, and the daily report then lists
  load as a detail. Memory alerts now name a 5% range ("Memory above 90% used (about 90-95%)")
  instead of the exact number, so a value that moves a little no longer sends a new message.
- New built-in plugin `airstack/pmg` for [SafeDep pmg](https://github.com/safedep/pmg)
  (docs/PMG.md). It checks that each user's pmg shims point to the installed pmg. A Homebrew
  upgrade can delete the versioned path that the shims name, and then npm, pip, uv and the other
  package managers exit 127. With `repair: true`, the 15-minute `host_alerter` run repairs the
  shims (`pmg setup install` as the user). The daily report adds `pmg setup doctor` results.
- New node verb `airstack machine plugin <ref> <command>`: node commands of built-in plugins.
  `airstack machine plugin --checks` runs every plugin check. `host_alerter.sh` calls it (turn
  it off with `PLUGIN_CHECKS: "false"`). Deploy writes each unit's plugin refs to its manifest
  (`AIRSTACK_PLUGINS` in `/etc/airstack/stacks/<project>.env`).
- `airstack fleet plugin <machine> <ref> [args]` names the plugin by its ref, for example
  `airstack/cloudflare verify`. The old form `fleet plugin <machine> cf-tunnel verify` still works
  with a warning (exit 0) when exactly one plugin has that command. When several plugins (or one
  plugin in several units) have it, airstack now fails and lists them. Before, it ran the first
  match. `--unit <name>` picks the unit.
- `airstack secrets get <machine|_fleet> <NAME> [--copy]` prints one secret value (issue #30).
  stdout gets only the value. `--copy` puts it on the clipboard (macOS `pbcopy`) instead. It
  unlocks with the normal key sources and never writes a file. Exit 2 when the file or the name
  does not exist. The `fleet access --apply` hint for the first console login now names this
  command.
- Plugin settings that change a machine have no code defaults (issue #15). Required:
  `airstack/cloudflare` `hostNetwork`, `memory`, `cpus`; `airstack/cliproxyapi` `memory` and, with
  `usageServer`, `usageServer.repo`, `.port`, `.memory`; `airstack/backup` `destination` and
  `retentionDays`; a schedule for every cron. `fleet check` names each missing key. To keep a
  machine as it is, set the old values: `memory: 128M`, `cpus: 0.5`, `hostNetwork: false`
  (cloudflare); `memory: 1G` (cliproxyapi); `repo:
  https://github.com/simple10/cliproxyapi-usage-server.git`, `port: 18090`, `memory: 512M`
  (usageServer); `destination: backups/`, `retentionDays: 30` (backup).
- `fleet check` fails when `host.dockerSubnet` is not an IPv4 subnet in CIDR form.
- With `hostNetwork: false`, the cloudflared address on the shared network is host 100 of
  `host.dockerSubnet`. Before, it was always 10.200.0.100. For `10.200.0.0/24` (the template) the
  address does not change. For a larger subnet that held 10.200.0.100 (for example
  `10.0.0.0/8`), cloudflared now gets host 100 of that subnet (`10.0.0.100`), and the container is
  recreated with the new address on the next deploy. airstack has no setting to keep the old
  address. If a trustedProxies list or a firewall rule names 10.200.0.100, update it to the new
  address. Or change `host.dockerSubnet` to `10.200.0.0/24`, which also recreates the shared network.
  `fleet check` fails when the subnet has no host 100 (smaller than /25).
- Host security: SSH keys from `host.ssh.authorizedKeys` (`/etc/airstack/ssh-keys/<user>`) no
  longer warn "has SSH keys but is not the SSH admin". Keys in a user's own `~/.ssh` still warn.

## 0.1.0

The first public release.

### Fleet

- One fleet repo manages many VPS machines: `airstack.yaml`, `machines/<machine>.yaml`,
  reusable `stacks/<stack>/stack.yaml`, your own `plugins/` and `templates/`.
- Secrets stay in the fleet repo but are never committed: `.airstack/secrets/*.jsonc`, used as
  `${NAME}` in config. Output never prints a secret value.
- `airstack fleet check` validates the fleet offline: references, plugin scopes, secrets, users,
  host port collisions, rootless network rules.
- One machine can run many instances of the same stack, each with its own compose project, run
  user and install dir.
- `airstack init` creates a new fleet repo.
- Secrets encrypted at rest (age, per value): `airstack secrets status | init | encrypt | rekey | set
  | decrypt`. Names stay readable, so offline commands work locked; writing a secret needs no key.
  Unlock sources: env, keyCommand (e.g. 1Password with Touch ID), macOS Keychain, a key file, a
  passphrase prompt. A key inside the fleet repo fails `fleet check`. New fleets (`airstack init`)
  are encrypted by default. See docs/SECRETS.md and SECURITY.md.
- Templates (`.hbs`) render with airstack's own renderer, not Handlebars: the same syntax subset
  and byte-identical output, five fewer dependencies. Unsupported syntax (helpers, partials, `../`)
  stops with the file and line, and `fleet check` fails on it. See docs/TEMPLATES.md.
- No code defaults for settings that change a machine: `root`, `host.users.sudo`,
  `host.users.stack`, `host.ssh.port` and `host.dockerSubnet` are required. The machine template
  writes them. The template's dev account is `devuser`.
- Login access: `host.console` (the provider console / KVM login: managed, `managed: false`, or
  `false`), `host.su`, `host.ssh.password` and `host.accounts`. No code defaults: the machine
  template writes every value. `airstack fleet access <machine> [--apply]` applies them with a
  backup, a rollback timer and a new-login check; `--install` runs it for a new machine. Deploy and
  the daily report check them (`logins`), including privileged accounts that are not declared.
- A YAML date in fleet config (for example `verified: 2026-11-30`) stays a date. Before, it became
  an empty mapping.
- airstack pins no image versions: the fleet config sets every image (`image:` on the
  cloudflare and cliproxyapi plugins, `usageServer.version`). A missing image fails; a floating
  tag (`:latest`) warns. `airstack fleet images` shows the configured, running and newest
  version of each image.

### Deploy

- `airstack deploy <machine>` renders, syncs and starts every unit of a machine (the machine unit
  plus one unit per stack instance). `--stack`, `--stage`, `--dry-run`, `--force`, `--prune`.
- `airstack deploy <machine> --install` sets up a fresh Ubuntu VPS: base packages, hardening,
  Docker, rootless Docker for dev users, verify, reboot, then SSH lockdown to the final port.
- Deploy puts the pinned airstack build on each machine (`/usr/local/lib/airstack/versions/`).
- Drift guard: deploy refuses to overwrite edits made on the machine that nobody pulled.
  `--force` overrides; the edits stay in the machine's config history.

### Config history and node verbs

- Each machine keeps a root-only git history of its managed files (`<root>/.stack`): deploys,
  edits made on the machine, rollbacks.
- `airstack pull <machine>` copies the live files to the controller and shows a redacted diff.
- Node verbs: `airstack machine status | check | report | logs | config read | config diff |
  history | snapshot | apply | restart | rollback`. Members of `airstack-admin` can run them
  without full sudo.
- Redaction removes secrets from every node output: known secret values, plugin rules and
  common token shapes. Each secret becomes a stable `[redacted:<name>:<hash>]` marker.

### Security

- Cloudflare Access guard: every public tunnel route must be behind Cloudflare Access. Deploy
  refuses (or warns) and the 15-minute scan alerts (or stops the tunnel) when a route is public.
- Daily host report on Telegram: short by default (problems plus a one-line summary).
  `airstack machine report --full` shows every check.
- Host security checks: firewall, SSH, accounts, persistence, secrets on disk, outbound
  connections, Tailscale, Docker.

### Tools

- `airstack doctor [--fix]` checks a controller, a fleet repo or a node.
- `airstack versions | update | install <version>`; `airstack fleet update | install`.
- `install.sh` installs airstack for your user only (`~/.local`), checks the release checksum,
  and refuses to run on a node.
