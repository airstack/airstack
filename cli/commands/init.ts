/**
 * airstack init [<dir>] — create a new fleet repo skeleton in <dir> (default: the current dir).
 *
 * Controller only, needs no fleet. Writes airstack.yaml (pinned to this airstack's version),
 * .gitignore, machines/web-1.yaml.example, stacks/ plugins/ templates/ (a README each) and
 * .airstack/secrets/_fleet.jsonc (mode 600).
 *
 * Refuses when <dir>/airstack.yaml exists. Never overwrites a file: an existing file is kept as it
 * is (an existing .gitignore only gets the `.airstack/` line appended when it lacks one).
 *
 * The templates are strings in this file: a compiled binary cannot read examples/ from disk.
 */

import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { VERSION } from '../lib/core.js'
import { EXIT, type Output } from '../lib/output.js'
import { createKey, writeSecretsBlock } from '../lib/secrets/actions.js'
import { TEMPLATE_VERSIONS } from '../lib/template-versions.js'

export const INIT_USAGE = `Usage: airstack init [<dir>] [--no-encryption]

Creates a new fleet repo in <dir> (default: the current directory):
  airstack.yaml, .gitignore, machines/web-1.yaml.example, stacks/, plugins/, templates/,
  .airstack/secrets/_fleet.jsonc (mode 600)
Secrets are encrypted at rest (age): init makes a key pair, stores the key in
~/.config/airstack/keys/<fleet>.key (outside the repo) and writes the public key into airstack.yaml.
--no-encryption writes secrets.encryption: none instead (plaintext secrets, on purpose).
Refuses when <dir>/airstack.yaml exists. Never overwrites a file.`

/** Fleet name from the directory name: lowercase letters, digits and dashes. */
export function fleetNameFor(dir: string): string {
  const n = basename(resolve(dir)).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  return /^[a-z]/.test(n) ? n : n ? `fleet-${n}` : 'my-fleet'
}

// ── templates ───────────────────────────────────────────────────────────────

const airstackYaml = (name: string, version: string) => `# Fleet root marker. airstack finds the fleet through this file:
#   ./airstack.yaml, --fleet <path>, or \`fleet:\` in ~/.config/airstack/config.yaml (never a parent dir).
airstack:
  # The airstack version every machine runs (deploy and \`airstack fleet update\` put it there).
  version: ${version}
fleet:
  name: ${name}
`

const GITIGNORE = `# .airstack/ holds secrets, staged deploy trees, logs and pulled machine files.
# Never commit it. deploy refuses to run when .airstack/ is not gitignored.
.airstack/
`

const MACHINE_EXAMPLE = `# Example machine. To use it:
#   1. Copy this file: cp machines/web-1.yaml.example machines/web-1.yaml
#   2. Change machine: and the file name to your machine's name (they must be the same).
#   3. Set host.ip, host.ssh and host.users for your machine.
#   4. Run: airstack fleet check
# airstack reads only machines/<name>.yaml and machines/<name>/machine.yaml. It ignores this file.
#
# airstack has no defaults for settings that change a machine: every one is written out here,
# so an airstack update never changes your machines.
# This file describes the FINISHED machine. \`airstack deploy web-1 --install\` gets a fresh box there.
machine: web-1

host:
  hostname: web-1
  ip: 192.0.2.10                 # or a secret: ip: \${WEB1_IP}
  timezone: UTC
  dockerSubnet: 10.200.0.0/24    # the shared Docker network (required)
  swap: 8G                       # swap file --install creates when the box has no swap (size or none)
  mail: off                      # no mail server on the box, port 25 blocked in and out (off or keep)
  ssh:
    user: adminroot              # the admin who runs deploys (default: users.sudo)
    port: 222                    # SSH port after setup (required)
    key: ~/.ssh/id_ed25519       # private key on this controller
    password: locked             # lock the SSH admin's password once the console login is verified (locked | keep)
    # expose: tailscale          # after lockdown: SSH only over the tailnet (docs/cli/deploy.md)
    # tailscaleHost: web-1       # tailnet address airstack connects to with expose: tailscale
    # bootstrapPort: 22          # a fresh box answers here (default 22) ...
    # bootstrapUser: root        # ... as this user (default root)
  users:
    sudo: adminroot              # SSH admin: full sudo + SSH key (required)
    stack: stackroot             # stack owner: root Docker daemon, no login (required)
    dev: [devuser]               # dev accounts, each with its own rootless Docker ([] = none)
    admins: [devuser]            # may run \`airstack machine ...\` on the box without full sudo
  # Login access (docs/ACCESS.md). airstack has no defaults here: every value is written out, so an
  # airstack update never changes a machine's logins. Deploy only checks these; to apply them:
  #   airstack fleet access web-1 --apply   (--install does it for a new machine)
  console:                       # the provider console (KVM) login: the way in when SSH fails
    user: kvmroot
    passwordSecret: KVMROOT_PASSWORD   # generated on first apply, kept in .airstack/secrets
    sudo: password               # password | nopasswd | none
    loginFrom: [tty1, ttyS0]     # only these console ttys; [] = no limit
    ssh: false                   # never an SSH login
    verified: ""                 # date you logged in once at the console (YYYY-MM-DD)
  # console: false               # opt out: no console login
  su: wheel                      # only the sudo group may use su (off = no limit)
  accounts: {}                   # accounts set up outside airstack (checked, never changed), e.g.
  #   ci-admin: { origin: my-ci, system: true, docker: systemd, sudo: none }

root: /srv/airstack              # machine root (required)

# Machine-level plugins. Built-in plugins always start with airstack/.
plugins:
  airstack/cron:
    defaultTimezone: UTC
    crons:
      host_cleanup:
        schedule: "4:00 AM"
      # host_alerter:
      #   schedule: "*/15 * * * *"
      #   env:
      #     TELEGRAM_BOT_TOKEN: \${HOSTALERT_TELEGRAM_BOT_TOKEN}
      #     TELEGRAM_CHAT_ID: \${HOSTALERT_TELEGRAM_CHAT_ID}
      # host_watchdog:               # alerts when host_alerter stops (docs/TELEGRAM.md)
      #   schedule: "*/30 * * * *"
      #   env:
      #     TELEGRAM_BOT_TOKEN: \${HOSTALERT_TELEGRAM_BOT_TOKEN}
      #     TELEGRAM_CHAT_ID: \${HOSTALERT_TELEGRAM_CHAT_ID}
  # airstack/cloudflare:
  #   image: cloudflare/cloudflared:${TEMPLATE_VERSIONS.cloudflared}   # required: the version you run (airstack never changes it)
  #   tunnelToken: \${CLOUDFLARE_TUNNEL_TOKEN}
  #   hostNetwork: false         # required: false = routes reach containers by name; true = host loopback
  #   memory: 128M               # required: container memory limit
  #   cpus: 0.5                  # required: container CPU limit
  #   access: { required: true, exempt: [], onDeploy: refuse, onScan: alert }

# Stack instances: instance name -> overlay. No \`stack:\` key = stacks/<instance name>/ in this repo.
stacks: {}
#  hello:
#    values: { port: 8080 }
#  cliproxy:
#    stack: airstack/cliproxy
#    plugins:
#      airstack/cliproxyapi:
#        image: eceasy/cli-proxy-api:${TEMPLATE_VERSIONS.cliProxyApi}   # required: the version you run
#        memory: 1G                                  # required: container memory limit
#        # usageServer:                              # optional: token usage dashboard (docs/CLIPROXYAPI.md)
#        #   version: ${TEMPLATE_VERSIONS.usageServer}
#        #   repo: https://github.com/simple10/cliproxyapi-usage-server.git
#        #   port: 18090
#        #   memory: 512M
#        #   uid: 1002                             # a user that can read transcriptsDir
#        #   gid: 1002
#        #   transcriptsDir: /home/devuser/.claude/projects
`

const STACKS_README = `# stacks/

One directory per reusable stack: \`stacks/<name>/stack.yaml\`, plus an optional
\`compose.yaml.hbs\` and \`deploy/\` directory.

A machine file runs a stack as an instance:

\`\`\`yaml
stacks:
  hello: {}              # uses stacks/hello/
  hello-2:
    stack: hello         # the same stack again, as a second instance
    values: { port: 8081 }
\`\`\`

Built-in stacks start with \`airstack/\` (for example \`airstack/cliproxy\`). A bare name
never falls back to a built-in.
`

const PLUGINS_README = `# plugins/

One directory per fleet plugin: \`plugins/<name>/index.ts\` exports \`register(config)\`.
Machine and stack files use it by its bare name (\`<name>\`). Built-in plugins start
with \`airstack/\`. A bare name never falls back to a built-in.
`

const TEMPLATES_README = `# templates/

Fleet-wide template overrides. When a stack or plugin names a template file that is not in
its own directory, deploy looks here first, then in airstack's built-in templates.
`

const SECRETS = `{
  // Secrets shared by every machine. Keep this file mode 600 and never commit it.
  // Per-machine values go in .airstack/secrets/<machine>.jsonc (they win over this file).
  // Format: a flat map of NAME: value. Config files use them as \${NAME} or \${NAME:-default}.
  // "CLOUDFLARE_TUNNEL_TOKEN": "..."
}
`

// ── command ─────────────────────────────────────────────────────────────────

export async function initCommand(args: string[], out: Output, cwd: string = process.cwd()): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    out.info(INIT_USAGE)
    return EXIT.OK
  }
  const bad = args.find((a) => a.startsWith('-') && a !== '--no-encryption')
  const pos = args.filter((a) => !a.startsWith('-'))
  if (bad || pos.length > 1) {
    out.fail(bad ? `unknown option: ${bad}` : 'init takes at most one directory')
    out.next('airstack init --help')
    return EXIT.USAGE
  }
  return initFleet(resolve(cwd, pos[0] ?? '.'), out, cwd, { encryption: !args.includes('--no-encryption') })
}

export async function initFleet(dir: string, out: Output, cwd: string = process.cwd(), opts: { encryption?: boolean } = {}): Promise<number> {
  const show = (p: string) => relative(cwd, p) || '.'
  const marker = join(dir, 'airstack.yaml')
  if (existsSync(marker)) {
    out.fail(`blocked: ${show(marker)} already exists; init never overwrites a fleet`)
    out.next(`airstack --fleet ${show(dir)} fleet check`)
    return EXIT.USAGE
  }
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    out.fail(`${show(dir)} exists and is not a directory`)
    return EXIT.USAGE
  }

  const dirs: [string, number][] = [
    [dir, 0o755], [join(dir, 'machines'), 0o755], [join(dir, 'stacks'), 0o755],
    [join(dir, 'plugins'), 0o755], [join(dir, 'templates'), 0o755],
    [join(dir, '.airstack'), 0o700], [join(dir, '.airstack', 'secrets'), 0o700],
  ]
  for (const [d, mode] of dirs) {
    if (!existsSync(d)) mkdirSync(d, { recursive: true, mode })
  }

  // airstack.yaml last: a failed init leaves no marker, so it can run again.
  const files: [string, string, number][] = [
    ['.gitignore', GITIGNORE, 0o644],
    ['machines/web-1.yaml.example', MACHINE_EXAMPLE, 0o644],
    ['stacks/README.md', STACKS_README, 0o644],
    ['plugins/README.md', PLUGINS_README, 0o644],
    ['templates/README.md', TEMPLATES_README, 0o644],
    ['.airstack/secrets/_fleet.jsonc', SECRETS, 0o600],
    ['airstack.yaml', airstackYaml(fleetNameFor(dir), VERSION), 0o644],
  ]
  for (const [rel, content, mode] of files) {
    const p = join(dir, rel)
    if (existsSync(p)) {
      if (rel === '.gitignore') {
        if (/^\/?\.airstack\/?\s*$/m.test(readFileSync(p, 'utf8'))) out.ok(`kept ${show(p)} (already ignores .airstack/)`)
        else {
          const text = readFileSync(p, 'utf8')
          appendFileSync(p, `${text === '' || text.endsWith('\n') ? '' : '\n'}\n${GITIGNORE}`)
          out.ok(`added .airstack/ to ${show(p)}`)
        }
      } else {
        out.warn(`kept ${show(p)} (exists; not overwritten)`)
      }
      continue
    }
    try {
      writeFileSync(p, content, { mode, flag: 'wx' })
      chmodSync(p, mode) // the umask may have removed bits; 600 must be exact for secrets
    } catch (e) {
      out.fail(`cannot write ${show(p)}: ${e instanceof Error ? e.message : String(e)}`)
      return EXIT.FAIL
    }
    out.ok(`created ${show(p)}${mode === 0o600 ? ' (mode 600)' : ''}`)
  }
  out.info(`fleet ${fleetNameFor(dir)} pins airstack ${VERSION}`)

  // Secrets at rest: on by default, written explicitly into airstack.yaml (docs/SECRETS.md).
  const name = fleetNameFor(dir)
  if (opts.encryption === false) {
    appendFileSync(marker, '\nsecrets:\n  encryption: none          # plaintext secrets, on purpose (airstack secrets init turns encryption on)\n')
    out.warn('secrets are not encrypted (--no-encryption)')
  } else {
    try {
      const k = await createKey({ root: dir, name }, { kind: 'file' })
      writeSecretsBlock(dir, [k.recipient], `${name} key (airstack init)`)
      out.ok(`secrets are encrypted at rest; the key is in ${k.where} (back it up: docs/SECRETS.md)`)
    } catch (e) {
      out.warn(`no secrets key made: ${e instanceof Error ? e.message : String(e)}. Run airstack secrets init later`)
    }
  }

  // Next steps.
  if (show(dir) !== '.') out.next(`cd ${show(dir)}`)
  if (!insideGitRepo(dir)) out.next('git init')
  out.next('cp machines/web-1.yaml.example machines/web-1.yaml   (then edit host.ip, host.ssh, host.users)')
  out.next('airstack fleet check')
  out.next('airstack deploy web-1 --install   (first-time setup of a fresh box)')
  return out.code()
}

function insideGitRepo(dir: string): boolean {
  const r = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
  return r.status === 0 && r.stdout.trim() === 'true'
}
