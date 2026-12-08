import { describe, expect, it } from 'vitest'
import { Output } from '../../../cli/lib/output'
import { configWarnings, DEFAULT_BIN, parseConfig, register } from '../../../cli/plugins/pmg/index'
import { makeNode, parseDoctor, pmgVersion, shimState, SHIM_SUBDIR, type PmgSys, type RunResult } from '../../../cli/plugins/pmg/node'
import type { DeployContext, NodeCommandContext } from '../../../cli/types'

const BREW = '/home/linuxbrew/.linuxbrew'
const cask = (v: string) => `${BREW}/Caskroom/pmg/${v}/pmg`
const shim = (bin: string, pm: string) => `#!/bin/sh
# PMG shim - do not edit, managed by pmg setup
PMG_BIN='${bin}'
if [ ! -x "$PMG_BIN" ]; then
  exit 127
fi
exec "$PMG_BIN" ${pm} "$@"
`
const PMS = ['npm', 'pip', 'uv', 'uvx', 'bun', 'npx']

/** A fake machine: files, executables, symlinks, users. runAs records calls and can "install". */
function fakeSys(opts: { installed?: string; shimsFor?: string | null; users?: string[]; install?: (user: string) => RunResult; doctor?: string }) {
  const files = new Map<string, string>()
  const execs = new Set<string>()
  const links = new Map<string, string>()
  const calls: string[][] = []
  const users = opts.users ?? ['devuser']
  const home = (u: string) => `/home/${u}`
  const writeShims = (u: string, bin: string) => { for (const pm of PMS) files.set(`${home(u)}/${SHIM_SUBDIR}/${pm}`, shim(bin, pm)) }
  if (opts.installed) { execs.add(cask(opts.installed)); links.set(DEFAULT_BIN, cask(opts.installed)) }
  if (opts.shimsFor !== null) for (const u of users) writeShims(u, opts.shimsFor ?? DEFAULT_BIN)
  const sys: PmgSys = {
    passwd: (u) => (users.includes(u) ? { home: home(u), shell: '/bin/bash' } : undefined),
    runAs(user, _pw, argv) {
      calls.push([user, ...argv])
      if (argv[1] === 'setup' && argv[2] === 'install') {
        if (opts.install) return opts.install(user)
        writeShims(user, DEFAULT_BIN) // what pmg does when the brew link is trusted
        return { code: 0, out: 'ok', err: '' }
      }
      return { code: 0, out: opts.doctor ?? '', err: '' }
    },
    listDir: (dir) => { const k = [...files.keys()].filter((f) => f.startsWith(dir + '/')).map((f) => f.slice(dir.length + 1)).sort(); return k.length ? k : undefined },
    readFile: (f) => files.get(f),
    isExec: (f) => execs.has(links.get(f) ?? f),
    realpath: (f) => { const t = links.get(f) ?? f; return execs.has(t) ? t : undefined },
  }
  return { sys, calls, files }
}

function ctxFor(manifest: Record<string, string>) {
  const lines: string[] = []
  const out = new Output((l) => lines.push(l))
  const ctx = { manifest, out } as unknown as NodeCommandContext
  return { ctx, out, text: () => lines.join('\n') }
}
const M = (extra: Record<string, string> = {}) => ({ PMG_USERS: 'devuser', PMG_REPAIR: 'false', PMG_BIN: DEFAULT_BIN, ...extra })

describe('pmg plugin config', () => {
  it('needs users; repair defaults to false; bin defaults to the Homebrew link', () => {
    expect(parseConfig({ users: ['devuser'] })).toEqual({ users: ['devuser'], repair: false, bin: DEFAULT_BIN })
    expect(() => parseConfig({})).toThrow(/users is required/)
    expect(() => parseConfig(null)).toThrow(/users is required/)
  })

  it('refuses root, bad names, unknown keys, a non-boolean repair and a relative bin', () => {
    expect(() => parseConfig({ users: ['root'] })).toThrow(/root is not allowed/)
    expect(() => parseConfig({ users: ['a b'] })).toThrow(/not a valid user name/)
    expect(() => parseConfig({ users: ['devuser'], auto: true })).toThrow(/unknown key 'auto'/)
    expect(() => parseConfig({ users: ['devuser'], repair: 'yes' })).toThrow(/repair must be true or false/)
    expect(() => parseConfig({ users: ['devuser'], bin: 'pmg' })).toThrow(/absolute path/)
  })

  it('register: machine scope; a bad block throws at register time', () => {
    expect(register({ users: ['devuser'] }).scope).toBe('machine')
    expect(() => register({})).toThrow()
  })

  it('pre-stage writes the settings to the machine manifest and warns about unknown users and a missing alerter', async () => {
    const ctx = {
      config: { host: { devUsers: ['devuser'], brewOwner: 'devuser', sudoUser: 'adminroot' }, plugins: {} },
      manifest: { destination: '', entries: {} as Record<string, string> },
      errors: [] as DeployContext['errors'],
    } as unknown as DeployContext
    await register({ users: ['devuser', 'other'], repair: true }).hooks!['pre-stage']!(ctx, { users: ['devuser', 'other'], repair: true })
    expect(ctx.manifest.entries).toEqual({ PMG_USERS: 'devuser other', PMG_REPAIR: 'true', PMG_BIN: DEFAULT_BIN })
    expect(ctx.errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/'other' is not in host.users.dev/),
      expect.stringMatching(/no host_alerter cron.*repair: true does nothing/),
    ])
    expect(ctx.errors.every((e) => !e.fatal)).toBe(true)
  })

  it('no alerter warning when the machine has host_alerter', () => {
    const ctx = { config: { host: { devUsers: ['devuser'] }, plugins: { 'airstack/cron': { crons: { host_alerter: {} } } } } } as unknown as DeployContext
    expect(configWarnings(parseConfig({ users: ['devuser'] }), ctx)).toEqual([])
  })
})

describe('pmg shim state', () => {
  it('reads the version from Caskroom and Cellar paths', () => {
    expect(pmgVersion(cask('0.38.0'))).toBe('0.38.0')
    expect(pmgVersion(`${BREW}/Cellar/pmg/0.38.0/bin/pmg`)).toBe('0.38.0')
    expect(pmgVersion(DEFAULT_BIN)).toBeUndefined()
  })

  it('ok: shims name the stable link', () => {
    const { sys } = fakeSys({ installed: '0.38.0' })
    expect(shimState(sys, 'devuser', DEFAULT_BIN)).toMatchObject({ kind: 'ok', detail: '6 shims use pmg 0.38.0' })
  })

  it('ok: shims name the current versioned path', () => {
    const { sys } = fakeSys({ installed: '0.38.0', shimsFor: cask('0.38.0') })
    expect(shimState(sys, 'devuser', DEFAULT_BIN).kind).toBe('ok')
  })

  it('broken: after brew upgrade the versioned path is gone (the devops failure)', () => {
    const { sys } = fakeSys({ installed: '0.38.0', shimsFor: cask('0.37.0') })
    const s = shimState(sys, 'devuser', DEFAULT_BIN)
    expect(s).toMatchObject({ kind: 'broken', repairable: true, title: 'pmg (devuser)' })
    expect(s.detail).toBe('shims name a pmg that is gone (pmg 0.37.0; installed: pmg 0.38.0). bun, npm, npx, pip and 2 more exit 127')
  })

  it('stale: shims name another pmg that still exists', () => {
    const { sys } = fakeSys({ installed: '0.38.0', shimsFor: '/usr/local/bin/pmg' })
    ;(sys as { isExec: (f: string) => boolean }).isExec = (f) => f === '/usr/local/bin/pmg' || f === DEFAULT_BIN || f === cask('0.38.0')
    ;(sys as { realpath: (f: string) => string | undefined }).realpath = (f) => (f === DEFAULT_BIN ? cask('0.38.0') : f)
    expect(shimState(sys, 'devuser', DEFAULT_BIN)).toMatchObject({ kind: 'stale', repairable: true })
  })

  it('no-shims, no-pmg, no-user, unknown-format', () => {
    expect(shimState(fakeSys({ installed: '0.38.0', shimsFor: null }).sys, 'devuser', DEFAULT_BIN)).toMatchObject({ kind: 'no-shims', repairable: true })
    expect(shimState(fakeSys({}).sys, 'devuser', DEFAULT_BIN)).toMatchObject({ kind: 'no-pmg', repairable: false })
    expect(shimState(fakeSys({ installed: '0.38.0' }).sys, 'ghost', DEFAULT_BIN)).toMatchObject({ kind: 'no-user' })
    const f = fakeSys({ installed: '0.38.0' })
    f.files.set(`/home/devuser/${SHIM_SUBDIR}/npm`, '#!/bin/sh\nexec pmg npm "$@"\n')
    expect(shimState(f.sys, 'devuser', DEFAULT_BIN)).toMatchObject({ kind: 'unknown-format', repairable: false })
  })
})

describe('pmg node commands and check', () => {
  it('check: fail line plus the repair command; reads only', () => {
    const f = fakeSys({ installed: '0.38.0', shimsFor: cask('0.37.0') })
    const c = ctxFor(M())
    expect(makeNode(f.sys).commands!.check.run([], c.ctx)).toBe(2)
    expect(c.text()).toMatch(/^fail pmg \(devuser\): shims name a pmg that is gone/m)
    expect(c.text()).toMatch(/^-> +airstack machine plugin airstack\/pmg repair$/m)
    expect(f.calls).toEqual([])
  })

  it('check --user picks one user and refuses one not in the config', () => {
    const f = fakeSys({ installed: '0.38.0', users: ['a1', 'b2'] })
    const c = ctxFor(M({ PMG_USERS: 'a1 b2' }))
    expect(makeNode(f.sys).commands!.check.run(['--user', 'b2'], c.ctx)).toBe(0)
    expect(c.text()).toBe('ok   pmg (b2): 6 shims use pmg 0.38.0')
    const d = ctxFor(M({ PMG_USERS: 'a1 b2' }))
    expect(makeNode(f.sys).commands!.check.run(['--user', 'root'], d.ctx)).toBe(3)
  })

  it('auto repair runs only with repair: true, only for broken or stale shims, as the user', () => {
    const off = fakeSys({ installed: '0.38.0', shimsFor: cask('0.37.0') })
    const c1 = ctxFor(M())
    makeNode(off.sys).check!(c1.ctx, { autoRepair: true, deep: false })
    expect(off.calls).toEqual([])
    expect(c1.out.code()).toBe(2)

    const on = fakeSys({ installed: '0.38.0', shimsFor: cask('0.37.0') })
    const c2 = ctxFor(M({ PMG_REPAIR: 'true' }))
    makeNode(on.sys).check!(c2.ctx, { autoRepair: true, deep: false })
    expect(on.calls).toEqual([['devuser', DEFAULT_BIN, 'setup', 'install']])
    expect(c2.text()).toBe('ok   pmg (devuser): repaired the shims with pmg setup install (6 shims use pmg 0.38.0)')
    expect(c2.out.code()).toBe(0)

    // The daily report (no autoRepair) never repairs.
    const rep = fakeSys({ installed: '0.38.0', shimsFor: cask('0.37.0') })
    makeNode(rep.sys).check!(ctxFor(M({ PMG_REPAIR: 'true' })).ctx, { autoRepair: false, deep: false })
    expect(rep.calls).toEqual([])

    // A user with no shims is never set up automatically.
    const none = fakeSys({ installed: '0.38.0', shimsFor: null })
    makeNode(none.sys).check!(ctxFor(M({ PMG_REPAIR: 'true' })).ctx, { autoRepair: true, deep: false })
    expect(none.calls).toEqual([])
  })

  it('a repair that does not fix the shims is a fail with pmg\'s last error line', () => {
    const f = fakeSys({ installed: '0.38.0', shimsFor: cask('0.37.0'), install: () => ({ code: 1, out: '', err: 'boom\npermission denied' }) })
    const c = ctxFor(M({ PMG_REPAIR: 'true' }))
    makeNode(f.sys).check!(c.ctx, { autoRepair: true, deep: false })
    expect(c.text()).toMatch(/^fail pmg \(devuser\): pmg setup install did not fix the shims \(exit 1: permission denied\)\. shims name a pmg that is gone/m)
  })

  it('repair command: sets up missing shims too, and leaves good ones alone', () => {
    const f = fakeSys({ installed: '0.38.0', shimsFor: null, users: ['a1', 'b2'] })
    f.files.set(`/home/b2/${SHIM_SUBDIR}/npm`, shim(DEFAULT_BIN, 'npm'))
    const c = ctxFor(M({ PMG_USERS: 'a1 b2' }))
    expect(makeNode(f.sys).commands!.repair.run([], c.ctx)).toBe(0)
    expect(f.calls).toEqual([['a1', DEFAULT_BIN, 'setup', 'install']])
    expect(c.text()).toMatch(/^ok +pmg \(a1\): repaired the shims/m)
    expect(c.text()).toMatch(/^ok +pmg \(b2\): nothing to repair/m)
  })

  it('no users in the manifest: fail, deploy first', () => {
    const c = ctxFor({})
    expect(makeNode(fakeSys({}).sys).commands!.check.run([], c.ctx)).toBe(2)
    expect(c.text()).toMatch(/no users in the machine manifest/)
  })
})

describe('pmg doctor', () => {
  const doc = (checks: object[], extra: object = {}) => JSON.stringify({ schema_version: 1, version: '0.38.0', health: 'protected', protected: true, checks, ...extra })
  const pass = (name: string) => ({ name, status: 'pass', message: 'fine' })

  it('all good: one ok line', () => {
    expect(parseDoctor('devuser', doc([pass('config-file'), pass('protection-npm'), { name: 'sandbox', status: 'off', message: 'x' }]))).toEqual([
      { level: 'ok', text: 'pmg doctor (devuser): protected, 2 checks passed (pmg 0.38.0)' },
    ])
  })

  it('fail and warn checks become lines with the fix; off and the shim check are skipped', () => {
    const lines = parseDoctor('devuser', doc([
      { name: 'shim-directory', status: 'fail', message: 'Shims missing or broken', fix: 'pmg setup install' },
      { name: 'protection-pip', status: 'fail', message: 'Malicious package not blocked', fix: 'check the proxy' },
      { name: 'dependency-cooldown', status: 'warn', message: 'Cooldown is off' },
      { name: 'sandbox', status: 'off', message: 'Limits what install scripts can access' },
    ], { health: 'unprotected', protected: false }))
    expect(lines).toEqual([
      { level: 'fail', text: 'pmg doctor (devuser): protection-pip: Malicious package not blocked', fix: 'check the proxy' },
      { level: 'warn', text: 'pmg doctor (devuser): dependency-cooldown: Cooldown is off', fix: undefined },
    ])
  })

  it('not protected without a failed check still warns', () => {
    expect(parseDoctor('u', doc([pass('a')], { health: 'degraded', protected: false }))).toEqual([{ level: 'warn', text: 'pmg doctor (u): health is degraded, not protected' }])
  })

  it('no JSON or another schema: one warn line, no guessing', () => {
    expect(parseDoctor('u', 'oops')[0]).toMatchObject({ level: 'warn', text: 'pmg doctor (u): pmg setup doctor --json gave no JSON' })
    expect(parseDoctor('u', JSON.stringify({ schema_version: 2 }))[0].text).toMatch(/unknown doctor schema_version 2/)
  })

  it('check with deep runs the doctor as the user', () => {
    const f = fakeSys({ installed: '0.38.0', doctor: doc([pass('config-file')]) })
    const c = ctxFor(M())
    makeNode(f.sys).check!(c.ctx, { autoRepair: false, deep: true })
    expect(f.calls).toEqual([['devuser', DEFAULT_BIN, 'setup', 'doctor', '--json']])
    expect(c.text().split('\n')).toEqual(['ok   pmg (devuser): 6 shims use pmg 0.38.0', 'ok   pmg doctor (devuser): protected, 1 checks passed (pmg 0.38.0)'])
  })
})
