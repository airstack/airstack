// Step `lockdown` with host.ssh.expose: tailscale — close the public SSH port so SSH works only over
// the tailnet. It must never lock out a box, so it:
//   1. refuses to start unless there is a way back in (a verified console login) and the tailnet path
//      can stay up (tailscale running, node key does not expire), and SSH over the tailnet works now;
//   2. allows SSH on tailscale0 BEFORE it removes the public rule;
//   3. installs a rescue timer on the box (unit files in /etc/systemd/system, so it survives a reboot)
//      that reopens the public port in RESCUE_MIN minutes, also counted again from a reboot;
//   4. removes the public rule, opens a NEW SSH connection over the tailnet, and only then stops the timer.
// If the new connection fails, the timer reopens the public port by itself, also after a reboot.
// Every remote command goes over the tailnet (ctx.remote dials host.ssh.tailscaleHost), so closing the
// public port never cuts airstack's own connection.

import { testSSHConnection } from '../lib/remote-script.js'
import type { SSHConfig } from '../types.js'
import { fail, type SetupContext } from './context.js'

export const RESCUE_UNIT = 'airstack-ssh-rescue'
export const RESCUE_MIN = 10
const UNIT_DIR = '/etc/systemd/system'

/** The rescue service + timer. The service reopens the port, logs it, and disables its own timer. */
export function rescueUnits(port: number): { service: string; timer: string } {
  return {
    service: [
      '[Unit]', `Description=airstack: reopen public SSH port ${port} (rescue after a tailscale lockdown)`, '',
      '[Service]', 'Type=oneshot',
      `ExecStart=/bin/sh -c 'ufw allow ${port}/tcp; logger -t airstack "rescue timer: reopened public SSH port ${port}"; systemctl disable ${RESCUE_UNIT}.timer'`, '',
    ].join('\n'),
    timer: [
      '[Unit]', `Description=airstack: rescue timer for public SSH port ${port}`, '',
      // OnActiveSec only. The timer is enabled, so after a reboot it starts again at boot and fires
      // RESCUE_MIN later. (OnBootSec would fire at once, because the box booted long ago.)
      '[Timer]', `OnActiveSec=${RESCUE_MIN}min`, '',
      '[Install]', 'WantedBy=timers.target', '',
    ].join('\n'),
  }
}

/** Stop, disable and remove the rescue units. Safe when they do not exist. */
const REMOVE_RESCUE = `sudo systemctl disable --now ${RESCUE_UNIT}.timer >/dev/null 2>&1; sudo systemctl stop ${RESCUE_UNIT}.service >/dev/null 2>&1; ` +
  `sudo rm -f ${UNIT_DIR}/${RESCUE_UNIT}.timer ${UNIT_DIR}/${RESCUE_UNIT}.service; sudo systemctl daemon-reload; sudo systemctl reset-failed ${RESCUE_UNIT}.timer ${RESCUE_UNIT}.service >/dev/null 2>&1; true`
const RULE_COMMENT = 'airstack ssh (tailscale)'

export interface TailscaleSelf {
  backendState: string
  /** RFC 3339 time, or '' when the node key never expires (tagged node or expiry disabled). */
  keyExpiry: string
  ips: string[]
  dnsName: string
}

/** Parse `tailscale status --json`. Throws on output that is not tailscale status JSON. */
export function parseTailscaleStatus(json: string): TailscaleSelf {
  const j = JSON.parse(json) as { BackendState?: string; Self?: { KeyExpiry?: string; TailscaleIPs?: string[]; DNSName?: string } }
  if (!j || typeof j !== 'object' || !j.Self) throw new Error('no Self entry in tailscale status')
  return {
    backendState: String(j.BackendState ?? ''),
    keyExpiry: j.Self.KeyExpiry ? String(j.Self.KeyExpiry) : '',
    ips: Array.isArray(j.Self.TailscaleIPs) ? j.Self.TailscaleIPs.map(String) : [],
    dnsName: String(j.Self.DNSName ?? '').replace(/\.$/, ''),
  }
}

/** True when `addr` names this node: one of its tailnet IPs, its MagicDNS name, or that name's first label. */
export function addressMatches(addr: string, self: TailscaleSelf): boolean {
  const a = addr.toLowerCase().replace(/\.$/, '')
  if (self.ips.includes(a)) return true
  const dns = self.dnsName.toLowerCase()
  return !!dns && (a === dns || a === dns.split('.')[0])
}

/** Public (any interface) UFW rules for `port`/tcp, from `ufw status` output. Rules "on <iface>" are not public. */
export function publicRules(ufwStatus: string, port: number): string[] {
  const re = new RegExp(`^${port}(/tcp)?(\\s+\\(v6\\))?\\s+(ALLOW|LIMIT)\\b`)
  return ufwStatus.split('\n').map((l) => l.trim()).filter((l) => re.test(l))
}

/** True when `ufw status` has an allow rule for `port`/tcp on tailscale0. */
export function hasTailnetRule(ufwStatus: string, port: number): boolean {
  const re = new RegExp(`^${port}(/tcp)?(\\s+\\(v6\\))?\\s+on tailscale0\\s+(ALLOW|LIMIT)\\b`)
  return ufwStatus.split('\n').some((l) => re.test(l.trim()))
}

export interface LockdownDeps {
  testSSH: (ssh: SSHConfig, timeoutSec: number) => Promise<boolean>
  log: (line: string) => void
}

const defaultDeps: LockdownDeps = { testSSH: testSSHConnection, log: (l) => console.log(l) }

export async function lockdownTailscale(ctx: SetupContext, deps: LockdownDeps = defaultDeps): Promise<void> {
  const { config, flags, ssh, remote } = ctx
  const { log } = deps
  const host = config.host
  const port = host.sshHardenedPort || host.sshPort
  const boot = host.sshBootstrapPort ?? 22
  const tsHost = host.sshTailscaleHost ?? ''
  // The port the rules are about (the hardened port), not the one this run happened to connect on.
  const tailnetSSH: SSHConfig = { host: tsHost, port, user: ssh.user, keyPath: ssh.keyPath }

  log(`\nSSH lockdown over Tailscale${flags.undo ? ' (UNDO: reopen the public port)' : ''}`)
  log(`  Target: ${ssh.user}@${tsHost}:${port} (tailnet)`)
  if (!tsHost) fail('host.ssh.tailscaleHost is not set. Set it to the tailnet address of this machine.')
  if (ssh.host !== tsHost) fail(`airstack does not connect over the tailnet (${ssh.host}). Set host.ssh.expose: tailscale.`)

  if (flags.undo) {
    await mustRun(ctx, `sudo ufw allow ${port}/tcp`, `reopen public port ${port}`)
    await remote.run(REMOVE_RESCUE)
    log(`ok   public SSH port ${port} is open again. The tailscale0 rule stays.`)
    log(`->   To connect over the public address again, set host.ssh.expose: public in the machine file.`)
    return
  }

  // ── 1. Checks before any change ─────────────────────────────────────────────
  const blockers: string[] = []
  const console_ = host.consoleState ?? 'undeclared'
  if (console_ !== 'verified' && console_ !== 'external') {
    blockers.push(`no verified console login (host.console is ${console_}). Log in once at the provider console, then set host.console.verified. It is your way back in if the tailnet fails.`)
  }

  log('\nChecking Tailscale on the machine...')
  const st = await remote.run('sudo tailscale status --json')
  if (st.exitCode !== 0) fail(`cannot read tailscale status over the tailnet (${tsHost}): ${st.stderr.trim() || 'no output'}`)
  let self: TailscaleSelf
  try {
    self = parseTailscaleStatus(st.stdout)
  } catch (e) {
    return fail(`cannot parse tailscale status: ${(e as Error).message}`)
  }
  if (self.backendState !== 'Running') blockers.push(`tailscale is ${self.backendState || 'not running'} (must be Running)`)
  if (self.keyExpiry) blockers.push(`the node key expires at ${self.keyExpiry}. When it expires, the tailnet path stops. Disable key expiry for this machine in the Tailscale admin console, or give it a tag.`)
  if (!addressMatches(tsHost, self)) blockers.push(`host.ssh.tailscaleHost (${tsHost}) is not this machine's tailnet address (${[...self.ips, self.dnsName].filter(Boolean).join(', ')})`)
  else log(`  ok   tailscale Running, address ${tsHost}, ${self.keyExpiry ? 'key expires' : 'node key never expires'}`)

  const ufw = await remote.run('sudo ufw status')
  if (!/^Status: active/m.test(ufw.stdout)) blockers.push('UFW is not active, so closing a rule closes nothing')
  const divert = await remote.run('sudo iptables -C INPUT -j ts-input 2>/dev/null && echo divert || echo nodivert')
  if (divert.stdout.trim() === 'divert') {
    log(`  warn tailscale netfilter mode lets tailnet traffic skip UFW. Lockdown still works. To fix: airstack deploy <machine> --install --step tailscale`)
  }
  const timerOk = await remote.run('command -v systemctl >/dev/null && echo ok')
  if (timerOk.stdout.trim() !== 'ok') blockers.push('systemctl is missing, so airstack cannot install the rescue timer')

  log('Testing a new SSH connection over the tailnet...')
  // The rescue timer is removed ONLY after a new tailnet connection worked in this run. --force never changes that.
  const tailnetWorks = await deps.testSSH(tailnetSSH, 15)
  if (!tailnetWorks) blockers.push(`a new SSH connection to ${ssh.user}@${tsHost}:${port} fails`)
  else log(`  ok   SSH over the tailnet works`)

  if (blockers.length) {
    for (const b of blockers) log(`fail ${b}`)
    if (!flags.force) fail('Lockdown stopped. Nothing changed. The public SSH port stays open (--force skips these checks).')
    log('warn --force given: lockdown continues although checks failed.')
  }

  const already = publicRules(ufw.stdout, port).length === 0 && publicRules(ufw.stdout, boot).length === 0 && hasTailnetRule(ufw.stdout, port)
  if (already) {
    if (!tailnetWorks) fail(`public SSH is closed and a new SSH connection over the tailnet fails. airstack leaves any rescue timer in place. Check tailscale, or use the provider console: sudo ufw allow ${port}/tcp`)
    await remote.run(REMOVE_RESCUE)
    log(`ok   already locked down: port ${port} is allowed only on tailscale0`)
    return
  }

  // ── 2. Allow SSH on the tailnet first ───────────────────────────────────────
  await mustRun(ctx, `sudo ufw allow in on tailscale0 to any port ${port} proto tcp comment '${RULE_COMMENT}'`, 'allow SSH on tailscale0')

  // ── 3. Rescue timer: reopens the public port unless step 5 stops it ─────────
  // Overwrite and restart: never remove an old rescue first (an earlier run may depend on it).
  const units = rescueUnits(port)
  await mustRun(ctx, `sudo tee ${UNIT_DIR}/${RESCUE_UNIT}.service >/dev/null`, 'write the rescue service', units.service)
  await mustRun(ctx, `sudo tee ${UNIT_DIR}/${RESCUE_UNIT}.timer >/dev/null`, 'write the rescue timer', units.timer)
  await mustRun(ctx, `sudo systemctl daemon-reload && sudo systemctl enable ${RESCUE_UNIT}.timer && sudo systemctl restart ${RESCUE_UNIT}.timer`, 'start the rescue timer')
  const armed = await remote.run(`systemctl is-active ${RESCUE_UNIT}.timer; systemctl is-enabled ${RESCUE_UNIT}.timer; true`)
  if (armed.stdout.split('\n').map((s) => s.trim()).filter(Boolean).join(' ') !== 'active enabled') {
    fail(`the rescue timer did not start (${armed.stdout.trim().replace(/\n/g, ' ')}). Lockdown stopped before it closed anything in this run.`)
  }
  log(`  ok   rescue timer: reopens public port ${port} in ${RESCUE_MIN} min (also after a reboot) unless lockdown finishes`)

  // ── 4. Remove the public rules ──────────────────────────────────────────────
  log(`Closing public SSH port ${port}...`)
  for (const p of new Set([port, boot])) await remote.run(`sudo ufw delete allow ${p}/tcp >/dev/null 2>&1; sudo ufw delete limit ${p}/tcp >/dev/null 2>&1; true`)
  const after = await remote.run('sudo ufw status')
  const left = [...publicRules(after.stdout, port), ...publicRules(after.stdout, boot)]
  if (left.length) log(`warn public rules are still there (airstack did not add them; remove by hand): ${left.join(' | ')}`)

  // ── 5. A NEW connection over the tailnet, then stop the timer ───────────────
  log('Testing a new SSH connection over the tailnet...')
  if (!(await deps.testSSH(tailnetSSH, 20))) {
    fail(`a new SSH connection over the tailnet fails after the change. The rescue timer reopens public port ${port} in ${RESCUE_MIN} min. Do not stop it. Then check tailscale on the machine.`)
  }
  await remote.run(REMOVE_RESCUE)
  const gone = await remote.run(`systemctl is-active ${RESCUE_UNIT}.timer; systemctl is-enabled ${RESCUE_UNIT}.timer; true`)
  if (/^(active|enabled)$/m.test(gone.stdout)) fail(`the rescue timer is still on. It reopens public port ${port}. Remove it: sudo systemctl disable --now ${RESCUE_UNIT}.timer`)
  const final = await remote.run('sudo ufw status')
  if (publicRules(final.stdout, port).length) {
    fail(`public SSH port ${port} is open again (the rescue timer fired before lockdown finished). Run lockdown again.`)
  }

  log(`\nok   lockdown complete. SSH port ${port} is allowed only on tailscale0.`)
  log(`->   Recovery if the tailnet fails: log in at the provider console as the console user, then run: sudo ufw allow ${port}/tcp`)
}

async function mustRun(ctx: SetupContext, cmd: string, what: string, stdin?: string): Promise<void> {
  const r = await ctx.remote.run(cmd, stdin === undefined ? undefined : { stdin })
  if (r.exitCode !== 0) fail(`cannot ${what}: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.exitCode}`}`)
}
