// host.ssh.authorizedKeys: SSH keys for users other than the SSH admin (issue #24).
//
//   host.ssh.authorizedKeys:
//     deployuser:
//       - key: ssh-ed25519 AAAA... build-1
//         from: [100.64.0.10]        # sshd from= (addresses, CIDRs, host patterns)
//         options: [restrict]        # optional authorized_keys flags
//         forward: [127.0.0.1:*]     # optional: local port forwarding (ssh -L) to these targets only
//
// Missing key = airstack changes nothing. A map (even {}) = airstack owns the keys of those users:
// access.sh writes them to root-owned /etc/airstack/ssh-keys/<user>, and sshd reads ONLY that file
// for them (Match User ... AuthorizedKeysFile), so the user cannot add a key. Only dev users may
// have keys here: never the SSH admin, a sudo user, the stack owner or the console user.
//
// forward: a user with any forward key gets `AllowTcpForwarding local` in its sshd Match block
// (access.sh). Each forward key gets permitopen="<target>" (and port-forwarding after restrict).
// The user's other keys get no-port-forwarding, so only a key that says forward can forward.

import { isPlainObject, type Plain } from '../merge.js'

export interface SshKeyEntry { key: string; from: string[]; options: string[]; forward: string[] }
export type SshKeys = Record<string, SshKeyEntry[]>

type Add = (key: string, message: string, level?: 'fail' | 'warn') => void

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/
const KEY_TYPES = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']
// type, base64 blob, optional comment. No quotes, backslashes or line breaks anywhere.
const KEY_RE = /^(\S+) ([A-Za-z0-9+/]+={0,3})( [^"\\\r\n]*)?$/
// An sshd from= pattern: address, CIDR, or host pattern with * and ?, optionally negated with !.
const FROM_RE = /^!?[0-9A-Za-z.:*?/_-]{1,253}$/
// A permitopen target: host:port, IPv6 in brackets, port a number or *.
const FORWARD_RE = /^(\[[0-9A-Fa-f:]+\]|[0-9A-Za-z.-]{1,253}):(\d{1,5}|\*)$/
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']
/** authorized_keys flags that only take rights away (no command=, no environment=). */
export const KEY_OPTIONS = ['restrict', 'no-port-forwarding', 'no-agent-forwarding', 'no-X11-forwarding', 'no-pty', 'no-user-rc']

export function parseSshKeys(v: unknown, add: Add): SshKeys | undefined {
  if (v === undefined || v === null) return undefined
  const base = 'host.ssh.authorizedKeys'
  if (!isPlainObject(v)) {
    add(base, 'must be a map of user name -> list of keys')
    return undefined
  }
  const out: SshKeys = {}
  for (const [user, list] of Object.entries(v)) {
    const ukey = `${base}.${user}`
    if (!USER_RE.test(user)) { add(ukey, 'not a valid user name'); continue }
    if (!Array.isArray(list)) { add(ukey, 'must be a list of keys'); continue }
    const entries: SshKeyEntry[] = []
    list.forEach((raw, i) => {
      const k = `${ukey}[${i}]`
      const e = (isPlainObject(raw) ? raw : { key: raw }) as Plain
      for (const f of Object.keys(e)) if (!['key', 'from', 'options', 'forward'].includes(f)) add(`${k}.${f}`, 'unknown key', 'warn')
      const key = String(e.key ?? '').trim()
      const m = KEY_RE.exec(key)
      if (!m || !KEY_TYPES.includes(m[1])) {
        add(`${k}.key`, `must be one public key line: <type> <base64> [comment], type one of ${KEY_TYPES.join(', ')}`)
        return
      }
      const from = list2(e.from)
      const bad = from.filter((f) => !FROM_RE.test(f))
      if (bad.length) { add(`${k}.from`, `not an address, CIDR or host pattern: ${bad.join(', ')}`); return }
      const options = list2(e.options)
      const badOpt = options.filter((o) => !KEY_OPTIONS.includes(o))
      if (badOpt.length) { add(`${k}.options`, `not allowed: ${badOpt.join(', ')}. Use: ${KEY_OPTIONS.join(', ')}`); return }
      const forward = list2(e.forward)
      const badFwd = forward.filter((t) => { const fm = FORWARD_RE.exec(t); return !fm || (fm[2] !== '*' && (Number(fm[2]) < 1 || Number(fm[2]) > 65535)) })
      if (badFwd.length) { add(`${k}.forward`, `not a host:port target (port a number or *): ${badFwd.join(', ')}`); return }
      if (forward.length && options.includes('no-port-forwarding')) { add(`${k}.forward`, 'conflicts with options: no-port-forwarding'); return }
      const far = forward.filter((t) => !LOOPBACK.includes(t.replace(/:[^:]*$/, '')))
      if (far.length) add(`${k}.forward`, `reaches past this machine: ${far.join(', ')}. Use 127.0.0.1:<port> unless the key must reach other hosts`, 'warn')
      if (!from.some((f) => !f.startsWith('!') && f !== '*')) add(`${k}.from`, `${from.length ? 'matches any address' : 'not set: this key works from any address'}. Set the source address (for example its tailnet IP)`, 'warn')
      entries.push({ key, from, options, forward })
    })
    out[user] = entries
  }
  return out
}

const list2 = (v: unknown): string[] => (v === undefined || v === null ? [] : (Array.isArray(v) ? v : [v]).map((x) => String(x).trim()))

interface HostLike {
  ssh: { user: string }
  users: { sudo: string; stack: string; dev: string[] }
  console: { kind: string; user?: string }
}

/** Keys may go only to dev users: never the SSH admin, the sudo user, the stack owner or the console user. */
export function checkSshKeyUsers(keys: SshKeys | undefined, h: HostLike, add: Add): void {
  if (!keys) return
  for (const user of Object.keys(keys)) {
    const k = `host.ssh.authorizedKeys.${user}`
    if (user === h.ssh.user || user === h.users.sudo) add(k, `'${user}' is the SSH admin (full sudo). Give another machine its own dev user, never the admin`)
    else if (user === h.users.stack) add(k, `'${user}' is the stack owner (root-equivalent, no SSH). Use a dev user`)
    else if ((h.console.kind === 'managed' || h.console.kind === 'external') && user === h.console.user) add(k, `'${user}' is the console login. Use a dev user`)
    else if (!h.users.dev.includes(user)) add(k, `'${user}' is not in host.users.dev. Keys go only to dev users`)
  }
}

/**
 * The authorized_keys line for one entry: [options,from="…",permitopen="…"] key. Input is validated
 * by parseSshKeys. userForwards = another key of this user forwards, so sshd allows forwarding for
 * the user: a key without forward then gets no-port-forwarding.
 */
export function authorizedLine(e: SshKeyEntry, userForwards = false): string {
  const fwd = e.forward ?? []
  const opts = [...e.options]
  if (fwd.length && opts.includes('restrict')) opts.push('port-forwarding')
  if (!fwd.length && userForwards && !opts.includes('restrict') && !opts.includes('no-port-forwarding')) opts.push('no-port-forwarding')
  if (e.from.length) opts.push(`from="${e.from.join(',')}"`)
  for (const t of fwd) opts.push(`permitopen="${t}"`)
  return opts.length ? `${opts.join(',')} ${e.key}` : e.key
}

/** Users with at least one forward key: sshd allows them local forwarding (SSH_FORWARD_USERS). */
export function forwardUsers(keys: SshKeys): string[] {
  return Object.entries(keys).filter(([, es]) => es.some((e) => (e.forward ?? []).length)).map(([u]) => u)
}

/** "user line" per key, one per line, for access.sh (SSH_KEYS). */
export function sshKeysEnv(keys: SshKeys): string {
  const fu = forwardUsers(keys)
  return Object.entries(keys).flatMap(([u, es]) => es.map((e) => `${u} ${authorizedLine(e, fu.includes(u))}`)).join('\n')
}
