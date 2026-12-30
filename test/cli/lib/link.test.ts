import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { addKeyEntry, devUser, findEntry, parseEndpoint, SOURCE_SCRIPT } from '../../../cli/lib/access/link'
import { makeTmpDir } from '../helpers'

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleEx dev@a-to-dev@b'
const OTHER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherOtherOtherOtherOtherOtherOtherOth other'
const FROM = '100.64.0.10'
const ENTRY = { key: KEY, from: [FROM], options: ['no-agent-forwarding', 'no-X11-forwarding'] }
const keysOf = (t: string) => (yaml.load(t) as any).host.ssh.authorizedKeys

describe('fleet link: endpoints', () => {
  it('parses machine and machine:user', () => {
    expect(parseEndpoint('web-1')).toEqual({ machine: 'web-1', user: undefined })
    expect(parseEndpoint('web-1:devuser')).toEqual({ machine: 'web-1', user: 'devuser' })
    for (const bad of ['', ':devuser', 'web-1:', 'web-1:Bad User', 'a:b:c', '-x']) expect(parseEndpoint(bad)).toBeUndefined()
  })

  it('takes the only dev user, and never a user that is not a dev user', () => {
    const m = (dev: string[]) => ({ name: 'web-1', host: { users: { dev } } }) as any
    expect(devUser(m(['devuser']))).toEqual({ user: 'devuser' })
    expect(devUser(m(['a', 'b']), 'b')).toEqual({ user: 'b' })
    expect(devUser(m(['a', 'b']))).toHaveProperty('error')
    expect(devUser(m([]))).toHaveProperty('error')
    expect(devUser(m(['devuser']), 'adminroot')).toHaveProperty('error')
  })
})

describe('fleet link: the machine file', () => {
  const file = (ssh: string) => `# top comment
machine: web-1
host:
  hostname: web-1
  ssh:
    user: adminroot   # the admin
    port: 222
${ssh}
  # users comment
  users:
    sudo: adminroot
root: /srv/airstack
`
  const cases: [string, string, unknown[]][] = [
    ['no authorizedKeys', '    # expose: tailscale', [ENTRY]],
    ['empty map', '    authorizedKeys: {}   # none', [ENTRY]],
    ['another user', `    authorizedKeys:\n      other:\n        - key: ${OTHER}`, [ENTRY]],
    ['the user has a key', `    authorizedKeys:\n      devuser:   # people\n        - key: ${OTHER}\n          from: [100.64.0.9]   # laptop`, [{ key: OTHER, from: ['100.64.0.9'] }, ENTRY]],
    ['list at the key indent', `    authorizedKeys:\n      devuser:\n      - key: ${OTHER}`, [{ key: OTHER }, ENTRY]],
    ['empty list', '    authorizedKeys:\n      devuser: []', [ENTRY]],
  ]
  it.each(cases)('%s: adds the entry and keeps every comment', (_n, ssh, want) => {
    const before = file(ssh)
    const after = addKeyEntry(before, 'devuser', KEY, FROM)!
    expect(after).toBeDefined()
    expect(keysOf(after).devuser).toEqual(want)
    const comments = (t: string) => t.match(/#.*/g)
    expect(comments(after)).toEqual(comments(before))
    expect(findEntry(after, 'devuser', KEY)).toEqual({ from: [FROM] })
  })

  it('refuses a layout it cannot edit safely', () => {
    expect(addKeyEntry(file(`    authorizedKeys: { devuser: [{ key: "${OTHER}" }] }`), 'devuser', KEY, FROM)).toBeUndefined()
    expect(addKeyEntry('host: { ssh: { port: 222 } }\n', 'devuser', KEY, FROM)).toBeUndefined()
    expect(addKeyEntry('machine: web-1\n', 'devuser', KEY, FROM)).toBeUndefined()
  })

  it('finds a key by its data, not by its comment', () => {
    const t = file(`    authorizedKeys:\n      devuser:\n        - ${OTHER} renamed`)
    expect(findEntry(t, 'devuser', OTHER)).toEqual({ from: [] })
    expect(findEntry(t, 'devuser', KEY)).toBeUndefined()
  })
})

describe('fleet link: the source script', () => {
  const home = makeTmpDir('link')
  const run = (env: Record<string, string>) =>
    spawnSync('sh', ['-s'], { input: SOURCE_SCRIPT, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, ALIAS: 'web-2', COMMENT: 'dev@web-1', ...env } as any })
  const alias = { STEP: 'alias', ADDRESS: '100.64.0.11', PORT: '222', TARGET_USER: 'devuser', HOST_KEY: 'ssh-ed25519 AAAAhost' }

  it('show writes nothing; key makes one pair and keeps it', () => {
    expect(run({ STEP: 'show' }).stdout).toBe('')
    expect(existsSync(join(home, '.ssh'))).toBe(false)
    const one = run({ STEP: 'key' })
    expect(one.status).toBe(0)
    expect(one.stdout).toMatch(/^PUB=ssh-ed25519 \S+ dev@web-1\n$/)
    expect(run({ STEP: 'key' }).stdout).toBe(one.stdout)
    expect(run({ STEP: 'show' }).stdout).toBe(one.stdout)
    expect(statSync(join(home, '.ssh/airstack/web-2_ed25519')).mode & 0o777).toBe(0o600)
  })

  it('alias keeps the user\'s config, adds one Include, and ssh resolves it', () => {
    mkdirSync(join(home, '.ssh'), { recursive: true })
    const own = 'Host github.com\n  User git\n'
    writeFileSync(join(home, '.ssh/config'), own)
    expect(run(alias).stdout).toBe('INCLUDED\n')
    expect(run(alias).stdout).toBe('')
    expect(readFileSync(join(home, '.ssh/config'), 'utf8')).toBe(`Include ~/.ssh/airstack/*.conf\n\n${own}`)
    expect(readFileSync(join(home, '.ssh/airstack/web-2.known_hosts'), 'utf8')).toBe('web-2 ssh-ed25519 AAAAhost\n')
    const conf = join(home, '.ssh/airstack/web-2.conf')
    expect(readFileSync(conf, 'utf8')).toContain('IdentityFile ~/.ssh/airstack/web-2_ed25519\n')
    const g = spawnSync('ssh', ['-F', conf, '-G', 'web-2'], { encoding: 'utf8' }).stdout
    for (const l of ['hostname 100.64.0.11', 'port 222', 'user devuser', 'hostkeyalias web-2']) expect(g).toContain(l)
  })
})
