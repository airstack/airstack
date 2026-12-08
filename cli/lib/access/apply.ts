/**
 * apply.ts — `airstack fleet access <machine> [--apply]`: change login access on one machine.
 *
 * The root script (deploy/setup/ubuntu/access.sh) plans or applies; this side decides what is
 * allowed, sends the console password on stdin, and confirms the result:
 *   1. guards: the SSH admin's password is locked only when another console login is proven
 *      (host.console.verified set, a different user, with a password on the machine)
 *   2. apply runs with a rollback timer on the machine
 *   3. a NEW SSH connection (no connection sharing) must log in and run `sudo -n true`;
 *      only then the timer stops. If not, the machine restores the old files by itself.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { CORE_ROOT } from '../core.js'
import type { Fleet, Machine } from '../fleet.js'
import { buildUnits } from '../units.js'
import { createRemoteExecutor, sshArgs, sshConfigFromHost, userHost } from '../ssh.js'
import { upsertSecret } from '../secrets-writer.js'
import type { SSHConfig } from '../../types.js'
import { forwardUsers, sshKeysEnv } from '../fleet/ssh-keys.js'

export interface AccessOptions {
  apply: boolean
  resetPassword?: boolean
  /** Seconds until the machine restores the old files (default 300). */
  rollbackSeconds?: number
}

export interface AccessLine { level: 'ok' | 'next' | 'warn' | 'fail'; text: string }

export interface AccessResult { ok: boolean; lines: AccessLine[] }

/** Whether host.ssh.password: locked may run now, and why not. Pure. */
export function lockDecision(m: Machine): { lock: boolean; reason?: string } {
  const a = m.host.access
  if (a.sshPassword !== 'locked') return { lock: false }
  const c = a.console
  const ssh = m.host.ssh.user
  if (c.kind === 'managed') {
    if (!c.verified) return { lock: false, reason: `host.console.verified is empty: log in once as ${c.user} at the provider console, then set the date` }
    return { lock: true }
  }
  if (c.kind === 'external') {
    if (c.user === ssh) return { lock: false, reason: `${ssh} is also the console login (host.console.user): locking its password ends console access` }
    return { lock: true }
  }
  if (c.kind === 'none') return { lock: true }
  return { lock: false, reason: 'host.console is not declared: declare the console login first (or host.console: false)' }
}

/** Environment for access.sh. Pure (no secrets). */
export function scriptEnv(m: Machine, opts: AccessOptions, lock: boolean, runId: string): Record<string, string> {
  const a = m.host.access
  const c = a.console
  return {
    PLAN_ONLY: String(!opts.apply),
    RUN_ID: runId,
    CONSOLE_KIND: c.kind,
    CONSOLE_USER: c.kind === 'managed' || c.kind === 'external' ? c.user : '',
    CONSOLE_SUDO: c.kind === 'managed' ? c.sudo : 'none',
    CONSOLE_TTYS: c.kind === 'managed' ? c.loginFrom.join(' ') : '',
    CONSOLE_SSH: c.kind === 'managed' ? String(c.ssh) : 'true',
    RESET_PASSWORD: String(!!opts.resetPassword),
    SU_MODE: a.su ?? '',
    SSH_USER: m.host.ssh.user,
    LOCK_SSH_PASSWORD: String(lock),
    ROLLBACK_SECONDS: String(opts.rollbackSeconds ?? 300),
    // host.ssh.authorizedKeys: "user line" per key. SSH_KEYS_MANAGED=false = leave keys alone.
    SSH_KEYS_MANAGED: String(a.sshKeys !== undefined),
    SSH_KEYS: a.sshKeys ? sshKeysEnv(a.sshKeys) : '',
    // Users with a forward key: AllowTcpForwarding local in their Match block.
    SSH_FORWARD_USERS: a.sshKeys ? forwardUsers(a.sshKeys).join(' ') : '',
  }
}

/** Today as YYYY-MM-DD on this controller (the owner's day, not UTC). */
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function parseLines(text: string): { lines: AccessLine[]; unit?: string; failed: boolean; planDone: boolean } {
  const lines: AccessLine[] = []
  let unit: string | undefined
  let failed = false
  let planDone = false
  for (const raw of text.split('\n')) {
    const l = raw.trim()
    if (!l) continue
    if (l.startsWith('ROLLBACK_UNIT=')) unit = l.slice('ROLLBACK_UNIT='.length)
    else if (l === 'APPLY_FAILED') failed = true
    else if (l === 'PLAN_DONE') planDone = true
    else if (l.startsWith('ok ')) lines.push({ level: 'ok', text: l.slice(3) })
    else if (l.startsWith('-> ')) lines.push({ level: 'next', text: l.slice(3) })
    else if (l.startsWith('warn ')) lines.push({ level: 'warn', text: l.slice(5) })
    else if (l.startsWith('fail ')) lines.push({ level: 'fail', text: l.slice(5) })
  }
  return { lines, unit, failed, planDone }
}

/** A fresh SSH connection (no ControlMaster) that logs in and runs sudo. */
async function proveNewLogin(ssh: SSHConfig): Promise<boolean> {
  const proc = Bun.spawn(['ssh', ...sshArgs(ssh), '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ConnectTimeout=10',
    userHost(ssh), 'sudo -n true && echo LOGIN_OK'], { stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(proc.stdout).text()
  return (await proc.exited) === 0 && out.includes('LOGIN_OK')
}

export async function accessRun(fleet: Fleet, m: Machine, opts: AccessOptions): Promise<AccessResult> {
  const lines: AccessLine[] = []
  const a = m.host.access
  const c = a.console
  if (c.kind === 'undeclared' && a.su === undefined && a.sshPassword === undefined && a.sshKeys === undefined) {
    return { ok: true, lines: [{ level: 'warn', text: 'nothing to do: host.console, host.su, host.ssh.password and host.ssh.authorizedKeys are not set' }] }
  }
  if (c.kind === 'external') lines.push({ level: 'ok', text: `console login ${c.user}: set up by hand (managed: false), not changed` })
  if (c.kind === 'none') lines.push({ level: 'ok', text: 'console login: none (host.console: false)' })

  const decision = lockDecision(m)
  if (a.sshPassword === 'locked' && !decision.lock) lines.push({ level: 'warn', text: `not locking the password of ${m.host.ssh.user}: ${decision.reason}` })

  // The console password: from the secrets file, else generated (and saved) on --apply.
  let password = ''
  if (c.kind === 'managed') {
    password = m.secrets[c.passwordSecret] ?? ''
    if (!password) {
      if (opts.apply) {
        password = randomBytes(24).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)
        await upsertSecret(fleet.root, m.name, c.passwordSecret, password)
        lines.push({ level: 'ok', text: `generated ${c.passwordSecret} and saved it to the machine secrets file` })
      } else lines.push({ level: 'next', text: `would generate ${c.passwordSecret} (machine secrets file)` })
    }
  }

  const ssh = sshConfigFromHost(buildUnits(fleet, m)[0].config.host)
  const remote = createRemoteExecutor(ssh)
  const runId = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')
  const env = scriptEnv(m, opts, decision.lock, runId)
  const script = readFileSync(join(CORE_ROOT, 'deploy/setup/ubuntu/access.sh'), 'utf-8')
  const envArgs = Object.entries(env).map(([k, v]) => `${k}=${shq(v)}`).join(' ')
  // The password goes on stdin (never argv/env). In plan mode a placeholder is enough.
  const stdin = c.kind === 'managed' ? `${password || (opts.apply ? '' : 'plan-only')}\n` : ''
  // Upload first: sudo logs its command line, so the script must not be on it.
  const up = await remote.run('f=$(mktemp /tmp/airstack-access.XXXXXX) && cat >"$f" && echo "$f"', { stdin: script })
  const file = up.stdout.trim()
  if (up.exitCode !== 0 || !file.startsWith('/tmp/airstack-access.')) {
    lines.push({ level: 'fail', text: `cannot upload the access script (exit ${up.exitCode}): ${up.stderr.trim().split('\n')[0] ?? ''}` })
    return { ok: false, lines }
  }
  const r = await remote.run(`sudo env ${envArgs} bash ${shq(file)}; rc=$?; rm -f ${shq(file)}; exit $rc`, { stdin })
  const parsed = parseLines(r.stdout)
  lines.push(...parsed.lines)

  if (!opts.apply) {
    const ok = parsed.planDone && !parsed.lines.some((l) => l.level === 'fail')
    if (!parsed.planDone) lines.push({ level: 'fail', text: `the plan did not finish (exit ${r.exitCode}): ${r.stderr.trim().split('\n')[0] ?? ''}` })
    return { ok, lines }
  }
  if (parsed.failed || !parsed.unit) {
    if (!parsed.failed) lines.push({ level: 'fail', text: `apply did not finish (exit ${r.exitCode}). If it got far enough to start the rollback timer, the machine restores the old files in ${env.ROLLBACK_SECONDS}s` })
    return { ok: false, lines }
  }

  // Prove that a new SSH login and sudo still work, then stop the rollback.
  if (!(await proveNewLogin(ssh))) {
    lines.push({ level: 'fail', text: `a new SSH login with sudo failed. The machine restores the old files in ${env.ROLLBACK_SECONDS}s (timer ${parsed.unit})` })
    return { ok: false, lines }
  }
  const stop = await remote.run(`sudo systemctl stop ${shq(`${parsed.unit}.timer`)}`)
  if (stop.exitCode !== 0) {
    lines.push({ level: 'fail', text: `could not stop the rollback timer ${parsed.unit}: the old files come back in ${env.ROLLBACK_SECONDS}s` })
    return { ok: false, lines }
  }
  lines.push({ level: 'ok', text: 'a new SSH login with sudo works; rollback cancelled' })
  if (c.kind === 'managed' && !c.verified) {
    lines.push({ level: 'next', text: `log in once as ${c.user} at the provider console (KVM). Password: airstack secrets get ${m.name} ${c.passwordSecret} --copy. Then set host.console.verified: ${localDate()}` })
  }
  return { ok: true, lines }
}
