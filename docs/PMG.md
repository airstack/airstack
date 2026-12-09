# pmg (SafeDep package manager guard)

[pmg](https://github.com/safedep/pmg) checks packages before `npm`, `pip`, `uv` and other
package managers install them. It works through **shims**: small scripts in
`~/.local/share/safedep/pmg/bin` that come first on `PATH` and run the package manager through pmg.

The built-in plugin `airstack/pmg` checks pmg on a machine and repairs its shims. airstack does not
install pmg. Homebrew does.

## Why shims break

Each shim names the pmg binary by a fixed path:

```sh
PMG_BIN='/home/linuxbrew/.linuxbrew/Caskroom/pmg/0.38.0/pmg'
```

pmg writes the stable Homebrew link (`/home/linuxbrew/.linuxbrew/bin/pmg`) only when it trusts
every directory on that path: each one must be owned by the user or root, and not writable by the
group or others. If one directory fails this test, pmg writes the versioned path and says nothing.
For example, a directory can belong to another account (one Homebrew owner for several users,
`host.users.brewOwner`), or be group-writable. `brew upgrade` deletes that directory,
and every shim exits with code 127. Package managers stop working until someone runs
`pmg setup install` again.

This fails closed: a broken shim never runs the package manager without pmg.

## Config

Machine scope. In `machines/<machine>.yaml`:

```yaml
plugins:
  airstack/pmg:
    users: [devuser]   # accounts that use pmg shims (required)
    repair: true       # optional, default false
    # bin: /home/linuxbrew/.linuxbrew/bin/pmg   # optional: where pmg is
```

| Key | Meaning |
|---|---|
| `users` | Accounts to check. Required. `root` is not allowed. |
| `repair` | `true`: the 15-minute `host_alerter` run repairs broken or stale shims. Default `false`: it only alerts. |
| `bin` | The pmg on `PATH`. Default: Homebrew's link `/home/linuxbrew/.linuxbrew/bin/pmg`. |

Deploy writes these settings to the machine manifest (`/etc/airstack/stacks/airstack.env`, owned by
root). The node commands read them only from there.

The checks run from the `host_alerter` and `host_alerter_report` crons (plugin `airstack/cron`).
Deploy warns when the machine has no `host_alerter` cron.

## Commands

On the machine (root, sudo or the `airstack-admin` group):

```sh
airstack machine plugin airstack/pmg check     # shims point to the installed pmg (fast, reads only)
airstack machine plugin airstack/pmg doctor    # pmg setup doctor --json as each user (slow)
airstack machine plugin airstack/pmg repair    # pmg setup install as each user that needs it
```

`--user <name>` limits a command to one of the configured users. From a controller:
`airstack ssh <machine> -- airstack machine plugin airstack/pmg check`.

| Command | What it does | Changes |
|---|---|---|
| `check` | Reads `PMG_BIN` from each shim. **fail** when the path is gone (broken) or there are no shims. **fail** when the shims name a different pmg than `bin` (stale). **warn** when a shim has no `PMG_BIN` line (pmg changed its shim format). | Nothing. |
| `doctor` | Runs `pmg setup doctor --json` as each user. Each `fail` or `warn` check becomes a line with pmg's fix. `off` checks (optional hardening) are skipped. The shim check is skipped too, because `check` covers it. An unknown `schema_version` gives one warning. | Nothing in airstack. pmg installs known test packages to prove it blocks them. |
| `repair` | Runs `pmg setup install` as each user whose shims are missing, broken or stale, then checks again. | The user's shims and pmg's shell setup. |

pmg always runs as the user (`runuser -u <user>`), never as root. `doctor` and `repair` run through
the user's login shell (`-l -i -c`), so pmg sees the user's own `PATH` (shims first, nvm, …). A
`doctor` with a bare `PATH` would report false failures, for example "Shim directory not in PATH". airstack
reads the shims as the user too, so root never opens a file in a user's home.

## Alerts and the daily report

| When | What runs | Result |
|---|---|---|
| Every 15 minutes (`host_alerter`) | `airstack machine plugin --checks --auto-repair` | Broken or stale shims: with `repair: true`, a repair. A repair that works sends no alert. It writes one line to `logs/host_alerter.log`. A repair that fails, or `repair: false`, sends an alert. |
| Daily report (`host_alerter_report`) | `airstack machine plugin --checks --deep` | The shim check and `pmg setup doctor`. Problems show with their fix. Passed checks join the summary line. |

Auto repair never sets pmg up for a user who has no shims yet. Run `repair` for that.

After a failed auto repair, the 15-minute run waits 6 hours before it tries again. The alert stays
on meanwhile, with the same text. The wait is kept in `/var/lib/airstack/pmg/` (root only, mode
700). pmg's own error goes to `logs/host_alerter.log`, not to the alert, so the alert text
does not change between runs.

`airstack machine check` and `airstack machine report` leave out `pmg setup doctor` (it is slow).
Run `airstack machine plugin airstack/pmg doctor` for it.

To turn plugin checks off in the alerter, set `PLUGIN_CHECKS: "false"` in the cron's `env:`.

## Upstream

The versioned path comes from pmg's trust check (`trustedAlias` in `internal/shim`). It falls back
silently. See the pmg issue linked from the airstack changelog.
