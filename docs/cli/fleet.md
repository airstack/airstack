# fleet

`fleet` reads and checks the fleet repo. It also runs plugin commands for a machine and puts an
airstack version on machines. It is a controller verb. It needs a fleet.

Secrets are never printed. Where a config value comes from a secret, airstack shows `${NAME}`.

## Usage

```
airstack fleet list
airstack fleet show <machine>
airstack fleet config <machine> [<instance>]
airstack fleet check [<machine>... | '<pattern>' | --all]
airstack fleet access <machine> [--apply] [--reset-password]
airstack fleet link <from>[:<user>] <to>[:<user>] [--apply]
airstack fleet images [<machine>... | '<pattern>' | --all] [--offline]
airstack fleet plugin <machine> <ref> [<command>] [args] [--unit <name>]
airstack fleet update [<machine>... | '<pattern>' | --all]
airstack fleet install <version> <machine>...
airstack fleet --help
```

A **pattern** uses `*` (for example `'web-*'`). Put quotes around a pattern: zsh stops the whole
command, or expands the pattern, when it is not quoted.

## Terms

- **Machine file**: `machines/<name>.yaml` or `machines/<name>/machine.yaml`. One per machine.
- **Stack**: a reusable service definition in `stacks/<name>/stack.yaml`. Built-in stacks start
  with `airstack/` (for example `airstack/cliproxy`).
- **Instance**: one use of a stack on a machine. It has its own compose project, install directory
  and run user. The machine file lists instances under `stacks:`.
- **Unit**: what deploy deploys. Each machine has one machine unit (compose project `airstack`)
  and one unit per instance.

## fleet list

Lists the machines, their address, and their stack instances. `name=stack` means the instance
uses another stack. A machine with config errors gets a problem count.

| Option | Meaning |
|---|---|
| (none) | |

```
$ airstack fleet list
fleet example-fleet  (/home/alex/example-fleet)  pins airstack 0.1.0
web-1                192.0.2.10                   hello hello-dev=hello
web-2                192.0.2.11                   cliproxy=airstack/cliproxy   [1 problem(s): airstack fleet check web-2]
```

What it changes: nothing.

## fleet show

Shows the resolved summary of one machine: host, SSH, users, machine root, machine plugins, and
each instance with its run user, install directory and compose project. Then it prints the
problems of that machine.

| Argument | Meaning |
|---|---|
| `<machine>` | Machine name. Required. |

```
$ airstack fleet show web-1
machine  web-1  (machines/web-1.yaml)
host     192.0.2.10  hostname web-1  tz America/New_York
ssh      adminroot@192.0.2.10:222  (fresh box: root@:22; public)
users    sudo adminroot  stack stackroot  dev devuser
root     /srv/airstack
plugins  airstack/cron airstack/cloudflare
stack    hello  <- hello  user stackroot (stack)  dir /srv/airstack/stacks/hello  project hello
stack    hello-dev  <- hello  user devuser (dev)  dir /home/devuser/airstack/hello-dev  project hello-dev
```

`(stack)` means the instance runs in the root Docker daemon as the stack owner. `(dev)` means it
runs in the rootless Docker of a dev account.

What it changes: nothing.

## fleet config

Prints the merged config, one key per line. Each key has a tag that tells where it came from.

- Without `<instance>`: the machine's `host`, `root` and machine `plugins`.
- With `<instance>`: the merged config of that instance.

Merge order, lowest to highest: defaults, then `stack.yaml`, then the machine file overlay
(`stacks.<instance>`). Maps merge key by key. Lists replace the whole list. `null` deletes an
inherited key.

| Tag | Meaning |
|---|---|
| `[default]` | A value airstack computed (run user, install directory, compose project). |
| `[stack:<file>]` | From the stack file. |
| `[machine:<file>]` | From the machine file. |

| Argument | Meaning |
|---|---|
| `<machine>` | Machine name. Required. |
| `<instance>` | Instance name. Optional. |

```
$ airstack fleet config web-1 hello
# web-1/hello <- hello  (secrets shown as ${NAME})
values.port = 8080   [machine:machines/web-1.yaml]
values.tunnel = true   [machine:machines/web-1.yaml]
templates["compose.yaml"].src = compose.yaml.hbs   [stack:stacks/hello/stack.yaml]
deploy.sync.default = delete   [stack:stacks/hello/stack.yaml]
user = stackroot   [default]
installDir = /srv/airstack/stacks/hello   [default]
composeProject = hello   [default]
```

What it changes: nothing.

## fleet check

Checks the fleet offline. It connects to no machine. With no machine names, it checks all
machines.

It checks:

- `airstack.yaml` exists and parses. A missing `fleet.name` is a warning.
- Required machine keys: `root`, `host.users.sudo`, `host.users.stack`, `host.ssh.port`,
  `host.dockerSubnet`. airstack has no defaults for settings that change a machine, so an
  airstack update never changes one (`airstack init` writes them all).
- Machine names, file names and the `machine:` key. A machine defined twice. `.yml` files.
- References: `stack:` and plugin names. A bare name resolves only in the fleet repo. A built-in
  needs `airstack/`. Versioned (`@`) and other `publisher/name` references are not supported yet.
- Missing secrets: every `${NAME}` without a default must be in the secrets files.
- Plugin scopes: a machine-level plugin in a stack, or a stack-level plugin on a machine.
- `host_` crons in a stack (they are allowed on the machine only).
- Run users: an instance user must be `host.users.stack` or in `host.users.dev`.
- Install directories: absolute; a dev-user stack outside the machine root; no two instances in
  the same or nested directory.
- Compose projects: unique per machine; `airstack` is the machine project.
- Host ports: two services that publish the same host port.
- Rootless Docker: no shared `airstack` network, no host port below 1024, no host networking.
- Tailscale `ports` and `serve` entries that no stack publishes (warning).
- Swap: `host.swap` missing is a warning (set a size such as `8G`, or `none`). A value that is
  not a size fails.
- Mail: a `host.mail` value that is not `off` or `keep` fails.
- Login access: `host.console` missing is a warning (set it, or `false` to opt out); bad
  `console`, `su`, `ssh.password` or `accounts` values fail ([ACCESS.md](../ACCESS.md)).
- Images: a built-in plugin without its `image` setting fails. An image with a floating tag
  (`:latest` or no tag) is a warning (see [fleet images](#fleet-images)).
- Unknown keys (warning).

| Option | Meaning |
|---|---|
| `<machine>...` | Check these machines. Patterns work. |
| `--all` | Check all machines (the default). |

```
$ airstack fleet check
ok   web-1: 2 stack instance(s), 2 machine plugin(s)
```

```
$ airstack fleet check web-1
fail .airstack/secrets/web-1.jsonc CLOUDFLARE_TUNNEL_TOKEN: missing secret (referenced in machines/web-1.yaml, no default)
$ echo $?
2
```

What it changes: nothing.

## fleet access

Shows, or with `--apply` applies, the login access settings of one machine: the console (KVM)
user, `su`, the SSH admin's password. Plain deploy never changes these. See
[ACCESS.md](../ACCESS.md) for the settings, the safety steps (backup, rollback timer, a new SSH
login must work) and how to set up a console login.

| Option | Meaning |
|---|---|
| `--apply` | Change the machine. Without it: the plan only. |
| `--reset-password` | Set the console password again (from its secret). |

```
$ airstack fleet access web-1
web-1: login access (plan only; --apply changes the machine)
->   web-1: would create the console user kvmroot
->   web-1: would set the console password of kvmroot
->   web-1: would deny SSH logins for kvmroot (/etc/ssh/sshd_config.d/10-airstack-console.conf)
->   web-1: would give kvmroot sudo (password)
->   web-1: would limit kvmroot to console logins on tty1 ttyS0 (access.conf)
->   web-1: would limit su to the sudo group (pam_wheel in /etc/pam.d/su)
->   airstack fleet access web-1 --apply
```

What it changes: nothing without `--apply`.

## fleet link

Lets a dev user on one machine log in over SSH as a dev user on another machine. The two machines
must be on the same tailnet.

```
airstack fleet link <from>[:<user>] <to>[:<user>]           show the plan
airstack fleet link <from>[:<user>] <to>[:<user>] --apply   make the changes
```

You can leave out `:<user>` when the machine has only one user in `host.users.dev`. Only dev users
can be linked, never the SSH admin.

```
$ airstack fleet link web-1 build-1 --apply
devuser@web-1 -> devuser@build-1 (apply)
ok   web-1: devuser has the key ~/.ssh/airstack/build-1_ed25519
ok   machines/build-1.yaml: added the key to host.ssh.authorizedKeys.devuser, from 100.64.0.10 only
...
ok   devuser@web-1 -> devuser@build-1: login works. On web-1, as devuser: ssh build-1
->   commit machines/build-1.yaml in the fleet repo
```

What it changes with `--apply`:

1. On `<from>`: makes a key pair for this link. The private key never leaves the machine.
2. In the fleet repo: adds the public key to `host.ssh.authorizedKeys` of `<to>`. The key works only
   from the tailnet address of `<from>`.
3. On `<to>`: runs `fleet access <to> --apply`. This also applies other login settings of the
   machine file that are not applied yet. The plan lists them.
4. On `<from>`: writes the ssh alias `<to>` and the host key of `<to>` in `~/.ssh/airstack/`, and
   adds one `Include` line at the top of `~/.ssh/config`.
5. On `<from>`: logs in once as a test.

It is safe to run again: it uses the same key. If the tailnet address of a machine changes, change
`from:` in the machine file when needed, then run it again. See
[ACCESS.md](../ACCESS.md#link-two-machines) for how to remove a link.

## fleet images

Shows the container image of each service, one row per service:

- **fleet config**: the image the fleet config sets (from the rendered compose file)
- **running**: the image of the container on the machine now (`same` when it matches)
- **newest**: the newest version tag on Docker Hub (`-` for other registries)

Under the table, a `->` line names each service with a floating tag, a change that the next
deploy makes, or a newer version.

### Image versions

airstack pins no image versions. A version in airstack code gets old, and an airstack update
would change what runs on your machines. The fleet config sets every image, so `git diff` in
the fleet repo shows each version change. `airstack init` writes the versions that were current at
the airstack release (`cli/lib/template-versions.ts`); after that, you change them:

```yaml
plugins:
  airstack/cloudflare:
    image: cloudflare/cloudflared:2026.12.2
stacks:
  cliproxy:
    stack: airstack/cliproxy
    plugins:
      airstack/cliproxyapi:
        image: eceasy/cli-proxy-api:v8.1.40
        usageServer: { version: 0.1.9, ... }   # release of simple10/cliproxyapi-usage-server
```

- A built-in plugin without its image fails `fleet check` and deploy.
- A floating tag (`:latest` or no tag) works, but `fleet check` and deploy warn: a later
  deploy can run a different version, and a rollback cannot name the old one.
- A version tag or a digest (`@sha256:...`) gives repeatable deploys.

To update: change the tag in the machine file, `airstack deploy <machine>`, commit.

### Plugin settings with no default

The same rule covers other plugin settings that change a machine. If airstack had a default
and later changed it, every machine that used it would change on its next deploy. So these
keys have no default. The templates (`airstack init`, `examples/fleet`) write them. A missing
key fails `fleet check` and deploy, and the message names the key.

| Plugin | Key | Template value |
|---|---|---|
| `airstack/cloudflare` | `hostNetwork` | `false` (routes reach containers by name) |
| `airstack/cloudflare` | `memory` | `128M` |
| `airstack/cloudflare` | `cpus` | `0.5` |
| `airstack/cliproxyapi` | `memory` | `1G` |
| `airstack/cliproxyapi` | `usageServer.repo` (with `usageServer`) | `https://github.com/simple10/cliproxyapi-usage-server.git` |
| `airstack/cliproxyapi` | `usageServer.port` (with `usageServer`) | `18090` |
| `airstack/cliproxyapi` | `usageServer.memory` (with `usageServer`) | `512M` |
| `airstack/backup` | `destination` (with `sources` or `sets`) | `backups/` |
| `airstack/backup` | `retentionDays` (with `sources` or `sets`) | `30` |
| `airstack/cron` | `crons.<name>.schedule` | per cron |

Defaults that only change output or checks stay: report layout, alert thresholds
(`DISK_THRESHOLD`, ...), the Cloudflare Access guard (`access.*`). Values derived from other
keys stay too: the cloudflared address is host 100 of `host.dockerSubnet`.

| Option | Meaning |
|---|---|
| `<machine>...` | These machines. Patterns work. |
| `--all` | All machines (the default). |
| `--offline` | Fleet config only: no SSH, no registry. |

```
$ airstack fleet images web-1
web-1
  unit        service           fleet config                        running   newest
  airstack    cloudflared       cloudflare/cloudflared:2026.10.7    same      2026.11.1
  cliproxy    cli-proxy-api     eceasy/cli-proxy-api:v8.1.8         same      v8.1.8
-> web-1 airstack/cloudflared: newer: 2026.11.1
```

The running image comes from `sudo docker ps`. A dev-user stack runs in that user's rootless
Docker, which this does not read: its rows show `none`.

What it changes: nothing.

## fleet plugin

Runs a plugin command for one machine. You name the plugin by its ref, as the machine file does:
`airstack/<name>` for a built-in, a bare name for a fleet plugin. So two plugins with the same
name never clash.

| Argument | Meaning |
|---|---|
| `<machine>` | Machine name. Required. |
| `<ref>` | The plugin ref, for example `airstack/cloudflare`. Required. |
| `<command>` | Only when the plugin has more than one command. |
| `[args]` | Passed to the command. |
| `--unit <name>` | Before `<ref>`: the unit, when several units of the machine use the plugin. |

Built-in plugin commands:

| Ref | Subcommands |
|---|---|
| `airstack/cloudflare` | `verify`, `verify-api-token`, `list-tunnels`, `create-tunnel <name>` |
| `airstack/tailscale` | `status`, `apply` |
| `airstack/backup` | see `airstack/backup --help` |

The old form `fleet plugin <machine> <command>` (for example `cf-tunnel verify`) still works when
exactly one plugin of the machine has that command. It prints a `warn` line with the new form. The
exit code stays 0, so scripts keep working. When several plugins have the command, it fails, lists them and runs nothing (before, it
ran the first one).

When the plugin does not exist, airstack lists the plugin commands of that machine and exits 3.
When the machine has config errors, it exits 2 and runs nothing.

```
$ airstack fleet plugin web-1 airstack/cloudflare verify
```

Plugin commands that run on the machine itself (for example `airstack/pmg check`) are node
commands: `airstack ssh <machine> -- airstack machine plugin airstack/pmg check`
(see [machine.md](machine.md#plugin-commands)).

What it changes: depends on the command. `verify` and `status` read. `create-tunnel` creates a
tunnel in your Cloudflare account and saves its token as `CLOUDFLARE_TUNNEL_TOKEN` in
`.airstack/secrets/<machine>.jsonc` (it never prints the token). `tailscale apply` changes firewall rules on the machine.

## fleet update

Puts the pinned airstack version on machines. The pin is `airstack.version` in `airstack.yaml`.
Without a pin, it is the version of this controller. With no machine names, it updates all
machines.

| Option | Meaning |
|---|---|
| `<machine>...` | Update these machines. Patterns work. |
| `--all` | All machines (the default). |

A machine without `/etc/airstack/machine.yaml` fails with `-> airstack deploy <machine> --install`.

```
$ airstack fleet update
->   web-1: download https://github.com/airstack/airstack/releases/download/v0.1.0/airstack-0.1.0-linux-x64.tar.gz
ok   web-1: airstack installed 0.1.0
```

What it changes: on each machine, `/usr/local/lib/airstack/versions/<version>/` and the symlink
`/usr/local/bin/airstack`. Stacks keep running. See [versions.md](versions.md).

## fleet install

Puts one given airstack version on machines.

| Argument | Meaning |
|---|---|
| `<version>` | A version like `0.1.0`. Required. |
| `<machine>...` | One or more machines or patterns. Required. |

When `airstack.yaml` pins another version, airstack warns: the next deploy or `fleet update` puts
the pinned version back.

```
$ airstack fleet install 0.1.1 web-1
warn airstack.yaml pins 0.1.0: the next deploy or fleet update puts 0.1.0 back
ok   web-1: airstack installed 0.1.1
```

What it changes: the same as `fleet update`.

## Container logs

There is no `fleet logs` verb. Use one of these:

```sh
airstack ssh web-1 -- airstack machine logs hello
airstack ssh web-1 -- sudo docker logs --tail 100 hello-whoami
```
