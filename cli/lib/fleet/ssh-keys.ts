// host.ssh.authorizedKeys: SSH keys for users other than the SSH admin (issue #24).
//
//   host.ssh.authorizedKeys:
//     deployuser:
//       - key: ssh-ed25519 AAAA... devops1
//         from: [100.64.0.10]        # sshd from= (addresses, CIDRs, host patterns)
//         options: [restrict]        # optional authorized_keys flags
//
// Missing key = airstack changes nothing. A map (even {}) = airstack owns the keys of those users:
// access.sh writes them to root-owned /etc/airstack/ssh-keys/<user>, and sshd reads ONLY that file
// for them (Match User ... AuthorizedKeysFile), so the user cannot add a key. Only dev users may
// have keys here: never the SSH admin, a sudo user, the stack owner or the console user.

import { isPlainObject, type Plain } from '../merge.js'

export interface SshKeyEntry { key: string; from: string[]; options: string[] }
export type SshKeys = Record<string, SshKeyEntry[]>

type Add = (key: string, message: string, level?: 'fail' | 'warn') => void

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/
const KEY_TYPES = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']
// type, base64 blob, optional comment. No quotes, backslashes or line breaks anywhere.
const KEY_RE = /^(\S+) ([A-Za-z0-9+/]+={0,3})( [^"\\\r\n]*)?$/
// An sshd from= pattern: address, CIDR, or host pattern with * and ?, optionally negated with !.
const FROM_RE = /^!?[0-9A-Za-z.:*?/_-]{1,253}$/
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
      for (const f of Object.keys(e)) if (!['key', 'from', 'options'].includes(f)) add(`${k}.${f}`, 'unknown key', 'warn')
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
      if (!from.some((f) => !f.startsWith('!') && f !== '*')) add(`${k}.from`, `${from.length ? 'matches any address' : 'not set: this key works from any address'}. Set the source address (for example its tailnet IP)`, 'warn')
      entries.push({ key, from, options })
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

/** The authorized_keys line for one entry: [options,from="…"] key. Input is validated by parseSshKeys. */
export function authorizedLine(e: SshKeyEntry): string {
  const opts = [...e.options, ...(e.from.length ? [`from="${e.from.join(',')}"`] : [])]
  return opts.length ? `${opts.join(',')} ${e.key}` : e.key
}

/** "user line" per key, one per line, for access.sh (SSH_KEYS). */
export function sshKeysEnv(keys: SshKeys): string {
  return Object.entries(keys).flatMap(([u, es]) => es.map((e) => `${u} ${authorizedLine(e)}`)).join('\n')
}
