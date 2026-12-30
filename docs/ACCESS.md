# Login access

How you log in to a machine when everything works, and when SSH does not. This page covers the
`host:` settings `console`, `su`, `ssh.password` and `accounts`, the `airstack fleet access`
command, and the `logins` check in the daily report.

## The model

| Login | For | How |
|---|---|---|
| SSH admin (`host.ssh.user`, e.g. `adminroot`) | you and airstack, every day | SSH key only. Passwordless sudo (automation needs it). Its password can be locked. |
| Console user (`host.console.user`, e.g. `kvmroot`) | emergencies: SSH is broken | The provider console (KVM) only, with a password. Never SSH. |

Why two users:

- A stolen SSH key gives no console password. A stolen console password works only at the
  provider console, and your provider account protects that.
- The SSH admin needs no password. With its password locked, `su adminroot` cannot work.
- The console user is never used day to day, so a login by it is a clear signal.

Also, with `su: wheel`, only members of the `sudo` group may use `su`. A dev user, or an agent that
runs as one, cannot reach root through `su`, whatever passwords exist on the machine.

What this does not protect: whoever controls your provider account controls the machine (console,
rescue mode, guest agent). Use two-factor login on the provider account.

## No defaults: every value is written out

Login settings can lock you out of a machine. airstack has **no defaults** for them: a missing key
means "airstack does nothing". The machine template (`airstack init`) writes every value, so an
airstack update can never change a machine's logins on the next deploy.

Plain `deploy` never changes login access. It only checks it and warns. Changes happen only in:

- `airstack fleet access <machine> --apply`
- `airstack deploy <machine> --install` (a new machine; it runs the same apply)

## Settings

```yaml
host:
  ssh:
    user: adminroot
    password: locked             # locked | keep; missing = not managed
    authorizedKeys:              # SSH keys for dev users (see below); missing = not managed
      deployuser:
        - key: ssh-ed25519 AAAA... build-1
          from: [100.64.0.10]    # the source address (sshd from=); missing = warn
          options: [restrict]    # recommended: no forwarding, no pty. Also: no-port-forwarding, no-agent-forwarding, no-X11-forwarding, no-pty, no-user-rc
          forward: [127.0.0.1:3773]   # optional: ssh -L to these targets only (port may be *)
  console:                       # the provider console (KVM) login
    user: kvmroot
    passwordSecret: KVMROOT_PASSWORD   # generated on the first apply, kept in .airstack/secrets
    sudo: password               # password | nopasswd | none
    loginFrom: [tty1, ttyS0]     # only these console ttys (pam_access); [] = no limit
    ssh: false                   # never an SSH login (DenyUsers, no authorized_keys)
    verified: ""                 # the date you logged in once at the console (YYYY-MM-DD)
  su: wheel                      # wheel | off; missing = not managed
  accounts:                      # set up outside airstack: checked, never changed
    ci-admin: { origin: my-ci, system: true, docker: systemd, sudo: none }
    devuser: { sudo: [/usr/local/sbin/some-tool] }   # extra rights on top of its airstack role
```

`host.console` has four forms:

| Form | Meaning | `fleet check` and deploy |
|---|---|---|
| missing | nothing declared | **warn**: declare it, or opt out |
| `false` | no console login, on purpose | quiet |
| `{ user: adminroot, managed: false }` | an existing login you set up by hand | airstack checks it (exists, has a password), never changes it |
| the full block above | airstack manages it | airstack checks it; `fleet access --apply` creates and fixes it |

A managed console user must be its own account: not the SSH admin, the stack user or a dev user.

`host.accounts` lists accounts that something else set up (an installer, the provider). `docker`
is `none`, `group` (in the docker group) or `systemd` (a unit adds `SupplementaryGroups=docker`).
`sudo` is `none`, `all`, or a list of command paths. For an account with an airstack role
(e.g. a dev user), list only the extra rights.

### SSH keys for other users

`host.ssh.authorizedKeys` lets another machine (or a person) log in as a **dev user**. Use it, for
example, to let a dev box reach this machine. Never give another machine the SSH admin: that is root.

- Only users in `host.users.dev` may have keys. `fleet check` fails for the SSH admin, the sudo user,
  the stack owner and the console user.
- Set `from` to the source address, for example its tailnet IP. Then a copied key does not work from
  any other address. It does not help when the source machine itself is taken over: give the user
  only the access it needs.
- The keys go to `/etc/airstack/ssh-keys/<user>` (owned by root). sshd reads **only** that file for
  these users (`/etc/ssh/sshd_config.d/20-airstack-keys.conf`), so the user cannot add a key. The
  same file adds the users to `AllowUsers`.
- Missing `authorizedKeys`: airstack changes no keys. `authorizedKeys: {}`: airstack removes the
  keys and the sshd file it wrote.
- Use `options: [restrict]` unless the user needs a terminal or port forwarding. Without it, the
  key can reach ports that listen only on `127.0.0.1` on this machine (for example a database).
- `forward` lets the key open local port forwards (`ssh -L`), for example for a desktop app that
  talks to a server on this machine. List each target as `host:port`. The port may be `*`. Use
  `127.0.0.1` as the host: a target on another host warns, because the key then reaches past this
  machine. airstack adds `AllowTcpForwarding local` for the user in the sshd file and
  `permitopen="<target>"` to the key. The user's other keys get `no-port-forwarding`. Remote
  forwards (`ssh -R`) stay off. With `restrict`, the key keeps no pty but may forward.
- `--install` and `airstack fleet access <machine> --apply` write the keys. A plain deploy does not.
- The SSH admin's own `authorized_keys` is not managed. `--install` adds the controller key when it is
  missing and never removes a key. When you change the controller key, remove the old one by hand.

### Link two machines

To let a dev user on one machine log in as a dev user on another, use one command:

```
airstack fleet link web-1:devuser build-1:devuser           # the plan
airstack fleet link web-1:devuser build-1:devuser --apply
```

It makes the key, adds the `authorizedKeys` entry, applies it and tests the login. Then
`ssh build-1` works for `devuser` on `web-1`. Both machines must be on the tailnet, and the tailnet
policy must allow the connection. See [fleet link](cli/fleet.md#fleet-link).

A link gives a shell. Whoever controls `devuser` on `web-1` also controls `devuser` on `build-1`.

To remove a link:

1. Delete the entry from `host.ssh.authorizedKeys` in the machine file of `build-1`. If it was the
   only one, keep `authorizedKeys: {}`. Without the key, airstack leaves the old keys in place.
2. Run `airstack fleet access build-1 --apply`. The login stops here.
3. On `web-1`, delete `~/.ssh/airstack/build-1*`.

## airstack fleet access

```
airstack fleet access <machine>                    show the plan (changes nothing)
airstack fleet access <machine> --apply            apply it
airstack fleet access <machine> --apply --reset-password   also set the console password again
```

What `--apply` does, in this order:

1. Backs up every file it may change (`/etc/sudoers.d/airstack-console`,
   `/etc/ssh/sshd_config.d/10-airstack-console.conf`, `/etc/security/access.conf`,
   `/etc/pam.d/login`, `/etc/pam.d/su`) to `/var/lib/airstack/access-backup/<time>/`.
2. Starts a **rollback timer** (5 minutes). When it runs, it puts the files back.
3. Creates the console user, sets its password (from `passwordSecret`, sent on stdin, never on a
   command line), denies it SSH, writes its sudo rule, limits it to `loginFrom`, turns on
   `pam_access` for console logins.
4. `su: wheel`: adds `pam_wheel.so group=sudo` to `/etc/pam.d/su`.
   `ssh.authorizedKeys`: writes `/etc/airstack/ssh-keys/<user>` and
   `/etc/ssh/sshd_config.d/20-airstack-keys.conf` (both are in the backup too).
5. `ssh.password: locked`: locks the SSH admin's password, **only** when another console login is
   proven: a managed console with `verified` set, or a `managed: false` console that is another
   user. Otherwise it skips this step and says why.
6. Checks `visudo -c` and `sshd -t`, and with `sshd -T` that the SSH admin may still log in and
   that each key user reads only its root-owned file. On an error it restores the backup at once.
7. Reloads sshd. Then the controller opens a **new** SSH connection that must log in and run
   `sudo -n true`. Only then it stops the rollback timer. If that fails, the machine restores
   the old files by itself.

The console password is generated on the first apply when the secret does not exist yet.

### Set up the console login on an existing machine

1. Add the `console:` block (with `verified: ""`) and `su: wheel` to the machine file.
2. `airstack fleet access <machine>`: read the plan.
3. `airstack fleet access <machine> --apply`.
4. Log in once as the console user at the provider console (KVM). The password is
   `KVMROOT_PASSWORD` in `.airstack/secrets/<machine>.jsonc`. To copy it to the clipboard:
   `airstack secrets get <machine> KVMROOT_PASSWORD --copy`. Keep a copy in a password manager
   too: in an emergency, you may not have this laptop.
5. Set `verified:` to today's date. If you want the SSH admin's password locked, set
   `ssh.password: locked`.
6. `airstack fleet access <machine> --apply` again.

Never skip step 4: it is the only proof that the console login works.

## The logins check

The daily report (host_security.sh) and every deploy check login access against the machine file.
Deploy shows the problems as warnings. Run it alone on a machine with
`host_security.sh --logins`.

| Label | Checks |
|---|---|
| Console login | the console user exists and has a usable password; managed: no SSH keys, denied in sshd, the sudo rule, the tty limit |
| su | `su: wheel`: pam_wheel is on |
| SSH admin password | `ssh.password: locked`: the password is locked |
| Privileged accounts | every account with sudo, docker access (group or systemd) or SSH keys is an airstack role or listed in `host.accounts`, with the rights listed there |

Skip it with `SECURITY_SKIP="logins"` (cron env of `host_alerter_report`).
