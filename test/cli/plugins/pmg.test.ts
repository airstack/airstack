import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Output } from '../../../cli/lib/output'
import { configWarnings, DEFAULT_BIN, parseConfig, register } from '../../../cli/plugins/pmg/index'
import { loginArgv, makeNode, parseDoctor, parseScan, pmgVersion, RETRY_MS, SCAN_SCRIPT, shimState, SHIM_SUBDIR, type PmgSys, type RunResult } from '../../../cli/plugins/pmg/node'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  const state = new Map<string, string>()
  let clock = 1_000_000_000_000
  const users = opts.users ?? ['devuser']
  const home = (u: string) => `/home/${u}`
  const writeShims = (u: string, bin: string) => { for (const pm of PMS) files.set(`${home(u)}/${SHIM_SUBDIR}/${pm}`, shim(bin, pm)) }
  if (opts.installed) { execs.add(cask(opts.installed)); links.set(DEFAULT_BIN, cask(opts.installed)) }
  if (opts.shimsFor !== null) for (const u of users) writeShims(u, opts.shimsFor ?? DEFAULT_BIN)
  const sys: PmgSys = {
    passwd: (u) => (users.includes(u) ? { home: home(u), shell: '/bin/bash' } : undefined),
    runAs(user, _pw, argv, _t, login) {
      calls.push([user, ...argv, ...(login ? ['login'] : [])])
      if (argv[1] === 'setup' && argv[2] === 'install') {
        if (opts.install) return opts.install(user)
        writeShims(user, DEFAULT_BIN) // what pmg does when the brew link is trusted
        return { code: 0, out: 'ok', err: '' }
      }
      return { code: 0, out: opts.doctor ?? '', err: '' }
    },
    scanShims(_u, _pw, dir) {
      const names = [...files.keys()].filter((f) => f.startsWith(dir + '/')).map((f) => f.slice(dir.length + 1)).sort()
      if (!names.length) return undefined
      return names.map((name) => {
        const bin = files.get(`${dir}/${name}`)!.match(/^PMG_BIN='([^']*)'/m)?.[1] ?? ''
        const exec = Boolean(bin) && sys.isExec(bin)
        return { name, bin, exec, real: exec ? sys.realpath(bin)! : '' }
      })
    },
    isExec: (f) => execs.has(links.get(f) ?? f),
    realpath: (f) => { const t = links.get(f) ?? f; return execs.has(t) ? t : undefined },
    readState: (f) => state.get(f),
    writeState: (f, t) => { if (t === undefined) state.delete(f); else state.set(f, t) },
    now: () => clock,
  }
  return { sys, calls, files, state, tick: (ms: number) => { clock += ms } }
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

  it('a failed scan is scan-error (steady text, not repairable), never "no shims"', () => {
    const f = fakeSys({ installed: '0.38.0' })
    f.sys.scanShims = () => { throw new Error('runuser: cannot open session') }
    expect(shimState(f.sys, 'devuser', DEFAULT_BIN)).toMatchObject({ kind: 'scan-error', repairable: false, detail: 'could not read the shims as devuser', why: 'runuser: cannot open session' })
    const c = ctxFor(M({ PMG_REPAIR: 'true' }))
    makeNode(f.sys).commands!.repair.run([], c.ctx)
    expect(f.calls).toEqual([])
    expect(c.text()).toMatch(/^fail pmg \(devuser\): could not read the shims as devuser$/m)
    expect(c.text()).toMatch(/^ {5}pmg \(devuser\): runuser: cannot open session$/m)
  })

  it('parseScan: exit 3 = no dir; another non-zero exit throws (missing home, runuser error, timeout)', () => {
    expect(parseScan({ code: 3, out: '', err: '' })).toBeUndefined()
    expect(() => parseScan({ code: 1, out: 'npm\t/x\t1\t/x\n', err: 'spawnSync runuser ENOENT' })).toThrow(/ENOENT/)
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
    expect(on.calls).toEqual([['devuser', DEFAULT_BIN, 'setup', 'install', 'login']])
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
    // Steady alert text (no pmg output in it); the reason goes on an info line for the cron log.
    expect(c.text()).toMatch(/^fail pmg \(devuser\): shims name a pmg that is gone .* exit 127\. Auto repair failed; it tries again every 6 hours$/m)
    expect(c.text()).toMatch(/^ {5}pmg \(devuser\): pmg setup install: permission denied$/m)
  })

  it('after a failed auto repair it waits 6 hours; a good state clears the wait', () => {
    let ok = false
    const f = fakeSys({ installed: '0.38.0', shimsFor: cask('0.37.0'), install: (u) => (ok ? (f.files.set(`/home/${u}/${SHIM_SUBDIR}/npm`, shim(DEFAULT_BIN, 'npm')), PMS.forEach((pm) => f.files.set(`/home/${u}/${SHIM_SUBDIR}/${pm}`, shim(DEFAULT_BIN, pm))), { code: 0, out: '', err: '' }) : { code: 1, out: '', err: 'nope' }) })
    const m = M({ PMG_REPAIR: 'true' })
    const node = makeNode(f.sys)
    const alertLines = (t: string) => t.split('\n').filter((l) => /^(fail|warn)/.test(l))
    const c1 = ctxFor(m)
    node.check!(c1.ctx, { autoRepair: true, deep: false })
    expect(f.calls.length).toBe(1)
    expect(f.state.get('repair-failed-devuser')).toBeDefined()
    f.tick(RETRY_MS - 1)
    const c2 = ctxFor(m)
    node.check!(c2.ctx, { autoRepair: true, deep: false })
    expect(f.calls.length).toBe(1)
    // Same alert text right after the failed repair and during the wait: one alert, not two.
    expect(alertLines(c2.text())).toEqual(alertLines(c1.text()))
    f.tick(1)
    ok = true
    node.check!(ctxFor(m).ctx, { autoRepair: true, deep: false })
    expect(f.calls.length).toBe(2)
    expect(f.state.has('repair-failed-devuser')).toBe(false)
  })

  it('repair command: sets up missing shims too, and leaves good ones alone', () => {
    const f = fakeSys({ installed: '0.38.0', shimsFor: null, users: ['a1', 'b2'] })
    f.files.set(`/home/b2/${SHIM_SUBDIR}/npm`, shim(DEFAULT_BIN, 'npm'))
    const c = ctxFor(M({ PMG_USERS: 'a1 b2' }))
    expect(makeNode(f.sys).commands!.repair.run([], c.ctx)).toBe(0)
    expect(f.calls).toEqual([['a1', DEFAULT_BIN, 'setup', 'install', 'login']])
    expect(c.text()).toMatch(/^ok +pmg \(a1\): repaired the shims/m)
    expect(c.text()).toMatch(/^ok +pmg \(b2\): nothing to repair/m)
  })

  it('no users in the manifest: fail, deploy first', () => {
    const c = ctxFor({})
    expect(makeNode(fakeSys({}).sys).commands!.check.run([], c.ctx)).toBe(2)
    expect(c.text()).toMatch(/no users in the machine manifest/)
  })
})

describe('loginArgv', () => {
  it('builds one simply-quoted command; unknown shells fall back to /bin/sh; unsafe args throw', () => {
    expect(loginArgv('/bin/bash', ['/x/pmg', 'setup', 'doctor', '--json'])).toEqual(['/bin/bash', '-l', '-i', '-c', "exec '/x/pmg' 'setup' 'doctor' '--json'"])
    expect(loginArgv('/usr/sbin/nologin', ['/x/pmg'])[0]).toBe('/bin/sh')
    expect(() => loginArgv('/bin/bash', ["/x/p'mg"])).toThrow(/unsafe argument/)
  })

  // The real thing: a login + interactive shell, no TTY, stdin closed, rc files that print text.
  const shells = ['/bin/bash', '/bin/zsh', '/bin/sh', '/bin/dash', '/usr/bin/fish', '/opt/homebrew/bin/fish'].filter((s) => spawnSync('test', ['-x', s]).status === 0)
  for (const sh of shells) {
    it(`${sh}: runs argv as-is and the doctor JSON survives rc output`, () => {
      const home = mkdtempSync(join(tmpdir(), 'pmg-login-'))
      try {
        for (const rc of ['.profile', '.bash_profile', '.bashrc', '.zshrc', '.zprofile']) writeFileSync(join(home, rc), 'echo "welcome {to} the box"\n')
        mkdirSync(join(home, '.config', 'fish'), { recursive: true })
        writeFileSync(join(home, '.config', 'fish', 'config.fish'), 'echo "welcome {to} the box"\n')
        const tool = join(home, 'fakepmg')
        writeFileSync(tool, `#!/bin/sh\nprintf '{\\n  "schema_version": 1,\\n  "checks": [{"name": "a", "status": "pass"}],\\n  "args": "%s"\\n}\\n' "$*"\necho "bye }"\n`)
        chmodSync(tool, 0o755)
        const [cmd, ...args] = loginArgv(sh, [tool, 'setup', 'doctor', '--json'])
        const r = spawnSync(cmd, args, { encoding: 'utf-8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'], env: { HOME: home, PATH: '/usr/bin:/bin', TERM: 'dumb', ZDOTDIR: home, XDG_CONFIG_HOME: join(home, '.config') } })
        expect(r.status).toBe(0)
        expect(parseDoctor('u', r.stdout)[0]).toMatchObject({ level: 'ok' })
        expect(r.stdout).toContain('"args": "setup doctor --json"')
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })
  }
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

  it('reads the JSON when a login shell prints text around it', () => {
    expect(parseDoctor('u', 'Welcome {friend}!\n' + JSON.stringify(JSON.parse(doc([pass('a')])), null, 2) + '\nbye }\n')[0]).toMatchObject({ level: 'ok' })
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
    expect(f.calls).toEqual([['devuser', DEFAULT_BIN, 'setup', 'doctor', '--json', 'login']])
    expect(c.text().split('\n')).toEqual(['ok   pmg (devuser): 6 shims use pmg 0.38.0', 'ok   pmg doctor (devuser): protected, 1 checks passed (pmg 0.38.0)'])
  })
})

describe('pmg shim scan script (runs as the user)', () => {
  let dir: string
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'pmg-scan-'))) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const scan = (d: string) => {
    const r = spawnSync('/bin/sh', ['-c', SCAN_SCRIPT, 'sh', d], { encoding: 'utf-8', timeout: 5000 })
    return parseScan({ code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' })
  }

  it('reads PMG_BIN, tests it, resolves links; skips FIFOs, devices and dot files', () => {
    const shims = join(dir, 'bin')
    mkdirSync(shims)
    const real = join(dir, 'pmg-0.38.0')
    writeFileSync(real, '#!/bin/sh\n')
    chmodSync(real, 0o755)
    symlinkSync(real, join(dir, 'pmg'))
    writeFileSync(join(shims, 'npm'), shim(join(dir, 'pmg'), 'npm'))
    writeFileSync(join(shims, 'pip'), shim(join(dir, 'gone', 'pmg'), 'pip'))
    writeFileSync(join(shims, 'odd'), '#!/bin/sh\nexec pmg odd\n')
    writeFileSync(join(shims, '.hidden'), shim(real, 'x'))
    symlinkSync('/dev/zero', join(shims, 'zero'))
    execFileSync('mkfifo', [join(shims, 'fifo')])
    expect(scan(shims)).toEqual([
      { name: 'npm', bin: join(dir, 'pmg'), exec: true, real },
      { name: 'odd', bin: '', exec: false, real: '' },
      { name: 'pip', bin: join(dir, 'gone', 'pmg'), exec: false, real: '' },
    ])
  })

  it('no directory: undefined; empty directory: no shims', () => {
    expect(scan(join(dir, 'nope'))).toBeUndefined()
    expect(scan(dir)).toEqual([])
  })
})
