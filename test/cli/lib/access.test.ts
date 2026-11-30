// host.console / host.su / host.ssh.password / host.accounts: parsing, guards, manifest.

import { describe, expect, it } from 'vitest'
import { accessManifest, parseAccess, roleRights, type AccessConfig } from '../../../cli/lib/fleet/access'
import { lockDecision, scriptEnv } from '../../../cli/lib/access/apply'
import type { Machine } from '../../../cli/lib/fleet'

const parse = (h: Record<string, unknown>) => {
  const issues: { key: string; message: string; level: string }[] = []
  const a = parseAccess(h, (key, message, level = 'fail') => issues.push({ key, message, level }))
  return { a, issues }
}
const MANAGED = { user: 'kvmroot', passwordSecret: 'KVMROOT_PASSWORD', sudo: 'password', loginFrom: ['tty1', 'ttyS0'], ssh: false, verified: '' }

describe('parseAccess', () => {
  it('missing console: a warning, nothing managed', () => {
    const { a, issues } = parse({})
    expect(a.console.kind).toBe('undeclared')
    expect(a.su).toBeUndefined()
    expect(a.sshPassword).toBeUndefined()
    expect(issues).toEqual([expect.objectContaining({ key: 'host.console', level: 'warn', message: expect.stringMatching(/host.console: false to opt out/) })])
  })
  it('console: false opts out without a warning', () => {
    const { a, issues } = parse({ console: false })
    expect(a.console.kind).toBe('none')
    expect(issues).toEqual([])
  })
  it('managed: false only checks an existing login', () => {
    const { a, issues } = parse({ console: { user: 'adminroot', managed: false } })
    expect(a.console).toEqual({ kind: 'external', user: 'adminroot' })
    expect(issues).toEqual([])
  })
  it('a managed console needs every setting written out (no code defaults)', () => {
    const { a, issues } = parse({ console: { user: 'kvmroot', sudo: 'password' } })
    expect(a.console.kind).toBe('undeclared')
    expect(issues[0]).toMatchObject({ level: 'fail', message: expect.stringMatching(/missing passwordSecret, loginFrom, ssh, verified/) })
  })
  it('a full managed console; a YAML date for verified', () => {
    const { a, issues } = parse({ console: { ...MANAGED, verified: new Date('2026-11-29T00:00:00Z') }, su: 'wheel', ssh: { password: 'locked' } })
    expect(issues).toEqual([])
    expect(a.console).toMatchObject({ kind: 'managed', user: 'kvmroot', sudo: 'password', loginFrom: ['tty1', 'ttyS0'], ssh: false, verified: '2026-11-29' })
    expect(a.su).toBe('wheel')
    expect(a.sshPassword).toBe('locked')
  })
  it('verified: an unquoted YAML date, also in its string form after secret substitution', () => {
    const d = new Date('2026-11-30T00:00:00Z')
    expect((parse({ console: { ...MANAGED, verified: String(d) } }).a.console as { verified: string }).verified).toBe('2026-11-30')
    expect(parse({ console: { ...MANAGED, verified: 'soon' } }).issues[0].key).toBe('host.console.verified')
  })
  it('rejects bad values', () => {
    const { issues } = parse({ console: { ...MANAGED, sudo: 'yes', loginFrom: ['tty 1'] }, su: 'on', ssh: { password: 'gone' } })
    expect(issues.map((i) => i.key)).toEqual(['host.console.sudo', 'host.console.loginFrom', 'host.su', 'host.ssh.password'])
  })
  it('accounts: docker and sudo kinds; bad sudo fails', () => {
    const { a, issues } = parse({ console: false, accounts: { 'ci-admin': { origin: 'ci', system: true, docker: 'systemd' }, dev: { sudo: ['/usr/local/sbin/x'] }, bad: { sudo: 'some' } } })
    expect(a.accounts['ci-admin']).toEqual({ origin: 'ci', system: true, docker: 'systemd', sudo: 'none' })
    expect(a.accounts.dev.sudo).toEqual(['/usr/local/sbin/x'])
    expect(issues).toEqual([expect.objectContaining({ key: 'host.accounts.bad.sudo' })])
  })
})

const access = (over: Partial<AccessConfig> = {}): AccessConfig => ({ console: { kind: 'managed', ...MANAGED, sudo: 'password' } as AccessConfig['console'], accounts: {}, ...over })
const machine = (a: AccessConfig) => ({ name: 'web-1', host: { ssh: { user: 'adminroot' }, users: { sudo: 'adminroot', stack: 'stackroot', dev: ['dev1'], admins: ['dev1'] }, access: a } }) as unknown as Machine

describe('lockDecision: the SSH admin password is locked only with another proven console login', () => {
  it('not asked: no lock', () => expect(lockDecision(machine(access())).lock).toBe(false))
  it('managed, not verified: refused with the next step', () => {
    const d = lockDecision(machine(access({ sshPassword: 'locked' })))
    expect(d).toEqual({ lock: false, reason: expect.stringMatching(/verified is empty/) })
  })
  it('managed and verified: lock', () => {
    const a = access({ sshPassword: 'locked' }); (a.console as { verified: string }).verified = '2026-11-29'
    expect(lockDecision(machine(a)).lock).toBe(true)
  })
  it('external console that IS the SSH admin: refused', () => {
    expect(lockDecision(machine(access({ sshPassword: 'locked', console: { kind: 'external', user: 'adminroot' } }))).lock).toBe(false)
  })
  it('undeclared console: refused; opted out: allowed', () => {
    expect(lockDecision(machine(access({ sshPassword: 'locked', console: { kind: 'undeclared' } }))).lock).toBe(false)
    expect(lockDecision(machine(access({ sshPassword: 'locked', console: { kind: 'none' } }))).lock).toBe(true)
  })
})

describe('scriptEnv and the manifest', () => {
  it('the script env has no secrets and says plan unless --apply', () => {
    const e = scriptEnv(machine(access({ su: 'wheel' })), { apply: false }, false, '20261129T120000')
    expect(e).toMatchObject({ PLAN_ONLY: 'true', CONSOLE_KIND: 'managed', CONSOLE_USER: 'kvmroot', CONSOLE_TTYS: 'tty1 ttyS0', CONSOLE_SSH: 'false', SU_MODE: 'wheel', LOCK_SSH_PASSWORD: 'false' })
    expect(JSON.stringify(e)).not.toMatch(/PASSWORD=|KVMROOT_PASSWORD/)
  })
  it('roles: sudo user ALL, stack user docker group, admins the airstack command, console user per sudo', () => {
    const r = roleRights(machine(access()).host as never)
    expect(r.get('adminroot')!.sudo).toBe('all')
    expect(r.get('stackroot')!.docker).toBe('group')
    expect([...(r.get('dev1')!.sudo as Set<string>)]).toEqual(['/usr/local/bin/airstack'])
    expect(r.get('kvmroot')!.sudo).toBe('all')
  })
  it('manifest entries', () => {
    const e = accessManifest(machine(access({ su: 'wheel', accounts: { ci: { origin: 'x', system: true, docker: 'systemd', sudo: ['/a', '/b'] } } })).host as never)
    expect(e.ACCESS_CONSOLE).toBe('managed:kvmroot')
    expect(e.ACCESS_ACCOUNTS).toBe('ci:docker=systemd,sudo=/a|/b')
    expect(e.ACCESS_ROLES).toContain('adminroot:docker=none,sudo=all')
    expect(e.ACCESS_CONSOLE_TTYS).toBe('tty1 ttyS0')
  })
})

describe('isPlainObject', () => {
  it('a YAML date is a value, not a mapping (the config walkers keep it)', async () => {
    const { isPlainObject } = await import('../../../cli/lib/merge')
    expect(isPlainObject(new Date())).toBe(false)
    expect(isPlainObject({ a: 1 })).toBe(true)
    expect(isPlainObject(Object.create(null))).toBe(true)
  })
})
