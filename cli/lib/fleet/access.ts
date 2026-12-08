/**
 * access.ts — login access settings in `host:` (console login, su, SSH admin password, other accounts).
 *
 * These settings can lock you out of a machine, so airstack has NO defaults for them: a missing key
 * means "airstack does nothing". The machine template (`airstack init`) writes them explicitly.
 * Plain deploy only checks them (warnings); `airstack fleet access <machine> --apply` changes them.
 *
 *   console:  missing          warn: no console login declared
 *             false            opted out (no console login)
 *             { user, managed: false }   set up by hand: checked, never changed
 *             { user, passwordSecret, sudo, loginFrom, ssh, verified }   airstack manages it
 *   su:       wheel | off      wheel = only the sudo group may use su (pam_wheel); missing = not managed
 *   ssh.password: locked | keep   the SSH admin's password; missing = not managed
 *   accounts: { <user>: { origin, system, docker, sudo } }   set up outside airstack: checked only
 */

import { isPlainObject, type Plain } from '../merge.js'
import type { Issue } from './types.js'
import { parseSshKeys, type SshKeys } from './ssh-keys.js'

export type ConsoleSudo = 'password' | 'nopasswd' | 'none'

export type ConsoleConfig =
  | { kind: 'undeclared' }
  | { kind: 'none' }
  | { kind: 'external'; user: string }
  | {
    kind: 'managed'; user: string; passwordSecret: string; sudo: ConsoleSudo
    /** pam_access: the only ttys this user may log in on; [] = no restriction. */
    loginFrom: string[]
    /** false = never an SSH login (DenyUsers, no authorized_keys). */
    ssh: boolean
    /** Date the owner tested a console login; '' = not yet. */
    verified: string
  }

export interface AccountDecl {
  origin: string
  system: boolean
  /** Docker access the account has: none, docker group, or systemd SupplementaryGroups=docker. */
  docker: 'none' | 'group' | 'systemd'
  /** Extra sudo rights beyond its airstack role: none, all, or command paths. */
  sudo: 'none' | 'all' | string[]
}

export interface AccessConfig {
  console: ConsoleConfig
  su?: 'wheel' | 'off'
  sshPassword?: 'locked' | 'keep'
  accounts: Record<string, AccountDecl>
  /** host.ssh.authorizedKeys (undefined = airstack changes no keys): see ssh-keys.ts. */
  sshKeys?: SshKeys
}

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/
const TTY_RE = /^[a-zA-Z0-9]{1,32}$/
const CONSOLE_KEYS = ['user', 'passwordSecret', 'sudo', 'loginFrom', 'ssh', 'verified']

type Add = (key: string, message: string, level?: 'fail' | 'warn') => void

export function parseAccess(h: Plain, add: Add): AccessConfig {
  const ssh = (isPlainObject(h.ssh) ? h.ssh : {}) as Plain
  return {
    console: parseConsole(h.console, add),
    su: parseEnum(h.su, 'host.su', ['wheel', 'off'], add),
    sshPassword: parseEnum(ssh.password, 'host.ssh.password', ['locked', 'keep'], add),
    accounts: parseAccounts(h.accounts, add),
    sshKeys: parseSshKeys(ssh.authorizedKeys, add),
  }
}

function parseEnum<T extends string>(v: unknown, key: string, allowed: readonly T[], add: Add): T | undefined {
  if (v === undefined) return undefined
  if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T
  add(key, `must be ${allowed.join(' or ')}`)
  return undefined
}

function parseConsole(v: unknown, add: Add): ConsoleConfig {
  const key = 'host.console'
  if (v === undefined || v === null) {
    add(key, 'no console login declared. A console login (provider KVM) is the way in when SSH fails. '
      + 'Declare it (see docs/ACCESS.md), or set host.console: false to opt out', 'warn')
    return { kind: 'undeclared' }
  }
  if (v === false) return { kind: 'none' }
  if (!isPlainObject(v)) {
    add(key, 'must be false or a mapping (user: ...)')
    return { kind: 'undeclared' }
  }
  const user = String(v.user ?? '')
  if (!USER_RE.test(user)) {
    add(`${key}.user`, 'required: a user name (for example kvmroot)')
    return { kind: 'undeclared' }
  }
  if (v.managed === false) {
    for (const k of Object.keys(v)) if (k !== 'user' && k !== 'managed') add(`${key}.${k}`, 'not used with managed: false (airstack only checks this user)', 'warn')
    return { kind: 'external', user }
  }
  if (v.managed !== undefined && v.managed !== true) add(`${key}.managed`, 'must be true or false')
  // Managed: every setting must be written out. No code defaults (a later default change must not
  // change a machine).
  const missing = CONSOLE_KEYS.filter((k) => v[k] === undefined)
  if (missing.length) {
    add(key, `missing ${missing.join(', ')}. A managed console login needs every setting written out (airstack has no defaults for login access)`)
    return { kind: 'undeclared' }
  }
  for (const k of Object.keys(v)) if (!CONSOLE_KEYS.includes(k) && k !== 'managed') add(`${key}.${k}`, 'unknown key', 'warn')
  const sudo = parseEnum(v.sudo, `${key}.sudo`, ['password', 'nopasswd', 'none'], add) ?? 'none'
  const loginFrom = Array.isArray(v.loginFrom) ? v.loginFrom.map(String) : []
  if (!Array.isArray(v.loginFrom)) add(`${key}.loginFrom`, 'must be a list of ttys (for example [tty1, ttyS0]); [] = no restriction')
  for (const t of loginFrom) if (!TTY_RE.test(t)) add(`${key}.loginFrom`, `'${t}' is not a tty name (for example tty1, ttyS0)`)
  if (typeof v.ssh !== 'boolean') add(`${key}.ssh`, 'must be true or false')
  const passwordSecret = String(v.passwordSecret)
  if (!/^[A-Z][A-Z0-9_]*$/.test(passwordSecret)) add(`${key}.passwordSecret`, 'must be a secret name (for example KVMROOT_PASSWORD)')
  const verified = toDate(v.verified)
  if (verified === undefined) add(`${key}.verified`, 'must be a date (YYYY-MM-DD) or ""')
  return { kind: 'managed', user, passwordSecret, sudo, loginFrom, ssh: v.ssh === true, verified: verified ?? '' }
}

/**
 * YYYY-MM-DD from a YAML value: "" stays "". An unquoted YAML date arrives as a Date, or as its
 * string form after secret substitution; both are UTC midnight. undefined = not a date.
 */
function toDate(v: unknown): string | undefined {
  if (v === '' || v === undefined || v === null) return ''
  if (v instanceof Date) return isNaN(v.getTime()) ? undefined : v.toISOString().slice(0, 10)
  const s = String(v)
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const t = Date.parse(s)
  return isNaN(t) || !/\d{4}/.test(s) ? undefined : new Date(t).toISOString().slice(0, 10)
}

function parseAccounts(v: unknown, add: Add): Record<string, AccountDecl> {
  const out: Record<string, AccountDecl> = {}
  if (v === undefined) return out
  if (!isPlainObject(v)) {
    add('host.accounts', 'must be a map of user name -> settings')
    return out
  }
  for (const [name, raw] of Object.entries(v)) {
    const key = `host.accounts.${name}`
    if (!USER_RE.test(name)) { add(key, 'not a valid user name'); continue }
    const a = (isPlainObject(raw) ? raw : {}) as Plain
    for (const k of Object.keys(a)) if (!['origin', 'system', 'docker', 'sudo'].includes(k)) add(`${key}.${k}`, 'unknown key', 'warn')
    let sudo: AccountDecl['sudo'] = 'none'
    if (a.sudo === 'all' || a.sudo === 'none' || a.sudo === undefined) sudo = (a.sudo as 'all' | 'none' | undefined) ?? 'none'
    else if (Array.isArray(a.sudo) && a.sudo.every((c) => typeof c === 'string' && /^\/\S+$/.test(c))) sudo = a.sudo.map(String)
    else add(`${key}.sudo`, 'must be none, all, or a list of absolute command paths')
    out[name] = {
      origin: String(a.origin ?? ''),
      system: a.system === true,
      docker: parseEnum(a.docker, `${key}.docker`, ['none', 'group', 'systemd'], add) ?? 'none',
      sudo,
    }
  }
  return out
}

/** The airstack sudo rule for host.users.admins (cli/lib/node-setup.ts). */
export const AIRSTACK_BIN = '/usr/local/bin/airstack'

type Rights = { docker: AccountDecl['docker'] | 'any'; sudo: Set<string> | 'all' | 'any' }

/** Rights each airstack role gives: the sudo user, the stack user (docker group), admins, the console user. */
export function roleRights(host: HostLike): Map<string, Rights> {
  const m = new Map<string, Rights>()
  const get = (u: string): Rights => {
    if (!m.has(u)) m.set(u, { docker: 'none', sudo: new Set() })
    return m.get(u)!
  }
  get(host.users.sudo).sudo = 'all'
  get(host.ssh.user).sudo = 'all'
  get(host.users.stack).docker = 'group'
  for (const d of host.users.dev) get(d)
  for (const a of host.users.admins) { const r = get(a); if (r.sudo instanceof Set) r.sudo.add(AIRSTACK_BIN) }
  const c = host.access.console
  if (c.kind === 'managed') get(c.user).sudo = c.sudo === 'none' ? new Set() : 'all'
  if (c.kind === 'external' && !m.has(c.user)) m.set(c.user, { docker: 'any', sudo: 'any' })
  return m
}

interface HostLike {
  ssh: { user: string }
  users: { sudo: string; stack: string; dev: string[]; admins: string[] }
  access: AccessConfig
}

const rightsSpec = (r: { docker: string; sudo: Set<string> | string[] | string }) =>
  `docker=${r.docker},sudo=${r.sudo instanceof Set ? ([...r.sudo].sort().join('|') || 'none') : Array.isArray(r.sudo) ? (r.sudo.join('|') || 'none') : r.sudo}`

/** The access settings as manifest entries for the machine unit (read by host_security.sh). */
export function accessManifest(host: HostLike): Record<string, string> {
  const a = host.access
  const sshUser = host.ssh.user
  const c = a.console
  const e: Record<string, string> = {
    ACCESS_CONSOLE: c.kind === 'external' ? `external:${c.user}` : c.kind === 'managed' ? `managed:${c.user}` : c.kind,
    ACCESS_SU: a.su ?? '',
    ACCESS_SSH_USER: sshUser,
    ACCESS_SSH_PASSWORD: a.sshPassword ?? '',
    // user:docker=X,sudo=Y|Z (space separated). ROLES = what airstack roles give; ACCOUNTS = declared extras.
    ACCESS_ROLES: [...roleRights(host)].map(([u, r]) => `${u}:${rightsSpec(r)}`).join(' '),
    ACCESS_ACCOUNTS: Object.entries(a.accounts).map(([n, d]) => `${n}:${rightsSpec(d)}`).join(' '),
  }
  if (c.kind === 'managed') {
    e.ACCESS_CONSOLE_SUDO = c.sudo
    e.ACCESS_CONSOLE_TTYS = c.loginFrom.join(' ')
    e.ACCESS_CONSOLE_SSH = String(c.ssh)
  }
  return e
}

/** Turn parse issues into fleet Issues for one file. */
export function accessIssues(file: string): { issues: Issue[]; add: Add } {
  const issues: Issue[] = []
  return { issues, add: (key, message, level = 'fail') => issues.push({ level, file, key, message }) }
}
