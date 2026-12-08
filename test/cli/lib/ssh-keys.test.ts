import { describe, it, expect } from 'vitest'
import { parseSshKeys, checkSshKeyUsers, authorizedLine, sshKeysEnv } from '../../../cli/lib/fleet/ssh-keys'

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleEx build-1'
type I = { key: string; message: string; level: string }
const collect = () => {
  const issues: I[] = []
  return { issues, add: (key: string, message: string, level = 'fail') => issues.push({ key, message, level }) }
}
const host = { ssh: { user: 'adminroot' }, users: { sudo: 'adminroot', stack: 'stackroot', dev: ['deployuser'] }, console: { kind: 'managed', user: 'kvmroot' } }

describe('host.ssh.authorizedKeys', () => {
  it('missing means airstack changes nothing; {} means it owns the keys (and removes them)', () => {
    const c = collect()
    expect(parseSshKeys(undefined, c.add)).toBeUndefined()
    expect(parseSshKeys({}, c.add)).toEqual({})
    expect(c.issues).toEqual([])
  })

  it('builds the authorized_keys line with options and from=', () => {
    const c = collect()
    const k = parseSshKeys({ deployuser: [{ key: KEY, from: ['100.64.0.10', '100.64.0.0/10'], options: ['restrict'] }] }, c.add)!
    expect(c.issues).toEqual([])
    expect(authorizedLine(k.deployuser[0])).toBe(`restrict,from="100.64.0.10,100.64.0.0/10" ${KEY}`)
    expect(sshKeysEnv(k)).toBe(`deployuser restrict,from="100.64.0.10,100.64.0.0/10" ${KEY}`)
    expect(authorizedLine({ key: KEY, from: [], options: [] })).toBe(KEY)
  })

  it('a key with no from= warns; a bare string key is accepted', () => {
    const c = collect()
    parseSshKeys({ deployuser: [KEY] }, c.add)
    expect(c.issues).toEqual([expect.objectContaining({ level: 'warn', key: 'host.ssh.authorizedKeys.deployuser[0].from' })])
  })

  it('from: [*] or only negations warn like a missing from', () => {
    for (const from of [['*'], ['!192.0.2.4']]) {
      const c = collect()
      parseSshKeys({ deployuser: [{ key: KEY, from }] }, c.add)
      expect(c.issues).toEqual([expect.objectContaining({ level: 'warn', message: expect.stringMatching(/matches any address/) })])
    }
  })

  it.each([
    ['not a key', { key: 'hello' }, /must be one public key line/],
    ['unknown key type', { key: 'ssh-dss AAAAB3Nza build-1' }, /must be one public key line/],
    ['quote in the comment', { key: `${KEY}"x` }, /must be one public key line/],
    ['two lines', { key: `${KEY}\n${KEY}` }, /must be one public key line/],
    ['from with a quote', { key: KEY, from: ['192.0.2.4",command="x'] }, /not an address/],
    ['from with a comma', { key: KEY, from: ['192.0.2.4,198.51.100.8'] }, /not an address/],
    ['option that adds rights', { key: KEY, from: ['100.64.0.10'], options: ['command="sh"'] }, /not allowed/],
    ['option that is not a flag', { key: KEY, from: ['100.64.0.10'], options: ['permitopen'] }, /not allowed/],
  ])('fails: %s', (_n, entry, msg) => {
    const c = collect()
    const k = parseSshKeys({ deployuser: [entry] }, c.add)!
    expect(c.issues.filter((i) => i.level === 'fail').map((i) => i.message).join()).toMatch(msg)
    expect(k.deployuser).toEqual([])
  })

  it('keys go only to dev users', () => {
    for (const [user, msg] of [
      ['adminroot', /SSH admin/], ['stackroot', /stack owner/], ['kvmroot', /console login/], ['someone', /not in host.users.dev/],
    ] as const) {
      const c = collect()
      checkSshKeyUsers({ [user]: [] }, host, c.add)
      expect(c.issues.map((i) => i.message).join()).toMatch(msg)
    }
    const ok = collect()
    checkSshKeyUsers({ deployuser: [] }, host, ok.add)
    expect(ok.issues).toEqual([])
  })
})
