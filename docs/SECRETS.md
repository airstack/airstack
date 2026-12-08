# Secrets

Fleet secrets live in `.airstack/secrets/` in the fleet repo: `_fleet.jsonc` (every machine) and
`<machine>.jsonc` (one machine). Config files use them as `${NAME}`. `.airstack/` is never
committed. airstack prints a secret value only when you ask for one with `airstack secrets get`.

## Encryption at rest

With encryption on, each value in those files is encrypted on its own:

```jsonc
{
  "CLOUDFLARE_TUNNEL_TOKEN": "ENC[age:YWdlLWVuY3J5cHRpb24ub3JnL3Yx...]",
  "SUDO_USER_PASSWORD": "ENC[age:...]"
}
```

- The names stay readable, so `fleet check`, `fleet list`, `fleet show` and `fleet images
  --offline` work **without the key**, and `git diff` of a copied file shows which secret changed.
- Writing a secret needs **no key**: airstack encrypts to the public keys (recipients). So
  `--install` (generated passwords), `fleet access` (console password) and `create-tunnel`
  save secrets while the fleet stays locked.
- Only commands that use real values unlock: `deploy`, `status`, `ssh`, `pull`, and
  `fleet access | plugin | update | install | images` (without `--offline`).
- The format is standard [age](https://age-encryption.org): `ENC[age:<base64>]` is a base64 age
  file, so `age -d` opens it. airstack uses the age library by age's author, in TypeScript (no
  binary).

Machines do not change: they get the decrypted values at deploy, as before.

## Turn it on

New fleets: `airstack init` makes a key pair and writes this into `airstack.yaml` (public keys only,
safe to commit):

```yaml
secrets:
  encryption: age
  recipients:
    - age1...   # my-fleet key (airstack init)
```

Existing fleet:

```
airstack secrets init          # key pair: key to ~/.config/airstack/keys/<fleet>.key, public key to airstack.yaml
airstack secrets encrypt       # encrypt every plaintext value
airstack secrets status --test # check that this computer can unlock
```

**Back up the key.** Without it, nobody can read the secrets again.

`secrets.encryption: none` keeps plaintext secrets on purpose and silences the `fleet check`
warning. Without a `secrets:` block, `fleet check` warns.

## Where the key lives

airstack tries these sources in order and uses the first that gives a key:

| Source | Set up | Good for |
|---|---|---|
| `env` | `AIRSTACK_SECRETS_KEY=AGE-SECRET-KEY-1...` | CI, harnesses that inject secrets |
| `keyCommand` | a command that prints the key | **agents with a human in the loop**: a password manager CLI asks for Touch ID on each use |
| `keychain` | `airstack secrets init --keychain` (macOS) | you, at the terminal |
| `keyFile` | `~/.config/airstack/keys/<fleet>.key`, mode 600 (the default of `secrets init`) | simple setups, Linux |
| `prompt` | `airstack secrets init --passphrase`: the key sealed with a passphrase in `<keyFile>.age` | you, at a terminal (never an agent) |

Set the order and the command per fleet in `~/.config/airstack/config.yaml` (outside the repo):

```yaml
fleets:
  my-fleet:
    unlock: [keyCommand, keychain]         # default: env, keyCommand, keychain, keyFile, prompt
    keyCommand: op document get airstack-my-fleet
    # keyFile: ~/.config/airstack/keys/my-fleet.key
```

### 1Password

1. `airstack secrets init` (the key goes to `~/.config/airstack/keys/<fleet>.key`).
2. `op document create ~/.config/airstack/keys/<fleet>.key --title airstack-<fleet>`
3. In `~/.config/airstack/config.yaml`: `keyCommand: op document get airstack-<fleet>`.
4. `airstack secrets status --test`: 1Password asks for Touch ID, then the values decrypt.
5. Delete the key file: `rm ~/.config/airstack/keys/<fleet>.key`.

`op` asks for approval on each use, also when an agent runs the command, so you see and approve
every unlock.

### A key inside the fleet repo is refused

A key next to what it protects protects nothing: every copy of the repo (backup, sync, zip, an
agent reading the folder) would carry both. airstack refuses a key file inside the fleet repo, and
`fleet check` **fails** when any file under `.airstack/` holds an age secret key.

## Commands

| Command | Needs the key | What it does |
|---|---|---|
| `airstack secrets status [--test]` | only with `--test` | encryption, recipients, encrypted/plaintext counts, unlock sources |
| `airstack secrets init [--keychain \| --key-file <path> \| --passphrase]` | no | a new key pair |
| `airstack secrets encrypt` | no | encrypt every plaintext value |
| `airstack secrets set <machine\|_fleet> <NAME>` | no | store a value from stdin (a hidden prompt on a terminal) |
| `airstack secrets get <machine\|_fleet> <NAME> [--copy]` | if the value is encrypted | print one value; `--copy` puts it on the clipboard (macOS `pbcopy`) instead |
| `airstack secrets rekey` | yes | re-encrypt every value for the current `recipients` (in memory) |
| `airstack secrets decrypt --yes` | yes | write every value back as plaintext |

### Read one value

`airstack secrets get <machine|_fleet> <NAME>` prints only the value and a newline on stdout.
Messages go to stderr. For a machine, it looks in the machine file first, then in `_fleet.jsonc`
(the same lookup as deploy). A plaintext value prints as is. The command never writes a file.
To copy a password, use `--copy`: a pipe to `pbcopy` also copies the newline, and a console may
take that as Enter.

- Exit 2 with one `fail` line when the file or the name does not exist, or when the fleet cannot
  unlock.
- Exit 3 on a usage error or an unknown machine.
- `--copy` puts the value on the clipboard and prints `ok   copied <NAME> to the clipboard` on
  stderr. Nothing goes to stdout, so the value stays out of the terminal scrollback.

**Agents: do not run `secrets get` unless the owner asks for it.** The value then lands in the
agent transcript. If the owner needs a value, tell them the command, with `--copy`.

### More than one key

Add a second public key (a teammate, a CI key) to `secrets.recipients`. New values are encrypted
to every recipient. To re-encrypt the existing values for the new list: `airstack secrets rekey`
(it works in memory; no plaintext reaches the disk). To remove a key, delete it from the list,
then `rekey`.

## What this protects, and what not

See [SECURITY.md](../SECURITY.md).
