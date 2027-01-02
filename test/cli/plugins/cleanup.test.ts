import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Output } from '../../../cli/lib/output'
import { configWarnings, cronFile, parseConfig, parseSize, register } from '../../../cli/plugins/cleanup/index'
import { LOCKED, makeNode, taskArgv, type CleanupSys } from '../../../cli/plugins/cleanup/node'
import { decodeTasks, encodeTasks, notDue, type CleanupTask } from '../../../cli/plugins/cleanup/tasks'
import type { DeployContext, NodeCommandContext } from '../../../cli/types'

const GB = 1024 ** 3
const task = { user: 'devuser', dir: '/home/devuser/app', run: 'just prune-worktrees --idle 6h' }
const cfg = (over: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({ schedule: '0 * * * *', tasks: { trees: { ...task, ...over } }, ...top })

describe('cleanup plugin config', () => {
  it('parses a task; when is optional; the time limit defaults to 1 hour', () => {
    expect(parseConfig(cfg())).toEqual({ schedule: '0 * * * *', timezone: '', tasks: [{ name: 'trees', ...task, timeoutS: 3600 }] })
    expect(parseConfig(cfg({ when: { disk: { freeBelow: '90GB' } }, timeout: '45m' })).tasks[0]).toMatchObject({ when: { disk: { freeBelow: 90 * GB } }, timeoutS: 2700 })
  })

  it('a clock time becomes a daily cron line', () => {
    expect(parseConfig(cfg({}, { schedule: '4:00 AM' })).schedule).toBe('0 4 * * *')
    expect(() => parseConfig(cfg({}, { schedule: 'hourly' }))).toThrow(/schedule/)
    expect(() => parseConfig(cfg({}, { schedule: '0 * * * * root rm' }))).toThrow(/schedule/)
  })

  it('unknown keys and conditions fail at every level, so nothing is ignored', () => {
    expect(() => parseConfig({ ...cfg(), every: '1h' })).toThrow(/unknown key 'every'/)
    expect(() => parseConfig(cfg({ freeBelowGb: 90 }))).toThrow(/tasks.trees: unknown key 'freeBelowGb'/)
    expect(() => parseConfig(cfg({ when: { every: '24h' } }))).toThrow(/tasks.trees.when: unknown key 'every'/)
    expect(() => parseConfig(cfg({ when: { disk: { below: '90GB' } } }))).toThrow(/tasks.trees.when.disk: unknown key 'below'/)
    expect(() => parseConfig(cfg({ when: {} }))).toThrow(/is empty/)
    expect(() => parseConfig(cfg({ when: { disk: {} } }))).toThrow(/freeBelow is required/)
    expect(() => parseConfig(cfg({ when: null }))).toThrow(/must be a mapping/)
  })

  it('sizes: a whole number with a unit; a percentage is not supported yet', () => {
    expect(parseSize('500MB', 'x')).toBe(500 * 1024 ** 2)
    expect(parseSize('1 tb', 'x')).toBe(1024 * GB)
    for (const bad of ['90', 90, '20%', '0GB', '-5GB', '1.5GB', '']) expect(() => parseSize(bad, 'x')).toThrow(/must be a size/)
  })

  it('refuses root, a bad user, a relative dir, missing keys and a bad time limit', () => {
    expect(() => parseConfig(cfg({ user: 'root' }))).toThrow(/root is not allowed/)
    expect(() => parseConfig(cfg({ user: 'a b' }))).toThrow(/not a valid user/)
    expect(() => parseConfig(cfg({ user: undefined }))).toThrow(/user is required/)
    expect(() => parseConfig(cfg({ dir: 'app' }))).toThrow(/absolute path/)
    expect(() => parseConfig(cfg({ run: ' ' }))).toThrow(/run is required/)
    expect(() => parseConfig(cfg({ timeout: '2d' }))).toThrow(/timeout/)
    expect(() => parseConfig({ schedule: '0 * * * *', tasks: {} })).toThrow(/tasks is required/)
    expect(() => parseConfig({ tasks: { trees: task } })).toThrow(/schedule is required/)
    expect(() => parseConfig({ schedule: '0 * * * *', tasks: { 'Bad/Name': task } })).toThrow(/task name/)
    expect(() => register(null)).toThrow()
    expect(register(cfg()).scope).toBe('machine')
  })

  it('warns about an unknown user and a missing host_alerter', () => {
    const ctx = (crons: object) => ({ config: { host: { devUsers: ['devuser'] }, plugins: { 'airstack/cron': { crons } } } }) as unknown as DeployContext
    expect(configWarnings(parseConfig(cfg()), ctx({ host_alerter: {} }))).toEqual([])
    expect(configWarnings(parseConfig(cfg({ user: 'other' })), ctx({})).join()).toMatch(/'other' is not in.*no host_alerter/)
  })

  it('pre-stage and stage: tasks go to the manifest as one word, the cron line holds no command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cleanup-'))
    try {
      const raw = cfg({ run: `echo "a b" 'c' % $HOME\nsecond` })
      const ctx = {
        config: { host: { devUsers: ['devuser'], timezone: 'America/New_York' }, plugins: {}, stack: { projectName: 'airstack', installDir: '/srv/airstack/machine' } },
        manifest: { entries: {} as Record<string, string> }, registeredFiles: { hostFiles: [] as string[] }, errors: [], deployDir: dir,
      } as unknown as DeployContext
      const { hooks } = register(raw)
      await hooks!['pre-stage']!(ctx, raw)
      await hooks!.stage!(ctx, raw)
      expect(ctx.manifest.entries.CLEANUP_TASKS).toMatch(/^[A-Za-z0-9+/=]+$/)
      expect(decodeTasks(ctx.manifest.entries.CLEANUP_TASKS)[0].run).toBe(raw.tasks.trees.run)
      expect(ctx.registeredFiles.hostFiles).toEqual(['/etc/cron.d/airstack_cleanup_tasks'])
      const cron = readFileSync(join(dir, 'etc/cron.d/airstack_cleanup_tasks'), 'utf-8')
      expect(cron).toBe(cronFile(parseConfig(raw), '/srv/airstack/machine', 'America/New_York'))
      expect(cron).toContain('CRON_TZ=America/New_York\n0 * * * * root /usr/local/bin/airstack machine plugin airstack/cleanup run >> /srv/airstack/machine/logs/cleanup.log 2>&1\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function fake(o: { free?: number; code?: number; frees?: number; dir?: boolean; user?: boolean } = {}) {
  const state = new Map<string, string>()
  const ran: string[] = []
  const f = { free: o.free ?? 50 * GB, code: o.code ?? 0, frees: o.frees ?? 0, dir: o.dir ?? true }
  const sys: CleanupSys = {
    passwd: (u) => (o.user === false ? undefined : { home: `/home/${u}`, shell: '/bin/bash' }),
    isDir: () => f.dir,
    diskFree: () => f.free,
    exec: (t) => { ran.push(t.name); f.free += f.frees; return f.code },
    readState: (n) => state.get(n),
    writeState: (n, t) => { if (t === undefined) state.delete(n); else state.set(n, t); return true },
    now: () => new Date('2027-01-01T00:00:00Z'),
  }
  return { sys, state, ran, f }
}
const limit: CleanupTask = { name: 'trees', ...task, when: { disk: { freeBelow: 90 * GB } }, timeoutS: 3600 }
const always: CleanupTask = { name: 'always', ...task, timeoutS: 60 }
function call(sys: CleanupSys, tasks: CleanupTask[], what: string[] | 'check') {
  const out = new Output(() => {})
  const ctx = { manifest: { CLEANUP_TASKS: encodeTasks(tasks) }, out } as unknown as NodeCommandContext
  const n = makeNode(sys)
  const code = what === 'check' ? (n.check!(ctx, { autoRepair: true, deep: false }), out.code()) : n.commands![what[0]].run(what.slice(1), ctx)
  return { code, text: out.lines.join('\n') }
}

describe('cleanup run', () => {
  it('runs a task only when / has less free space than its limit; a task with no when always runs', () => {
    const low = fake({ free: 50 * GB })
    expect(call(low.sys, [limit, always], ['run']).code).toBe(0)
    expect(low.ran).toEqual(['trees', 'always'])
    const ok = fake({ free: 90 * GB })
    expect(call(ok.sys, [limit, always], ['run']).text).toContain('trees: not due (/ has 90 GB free, the limit is 90 GB)')
    expect(ok.ran).toEqual(['always'])
  })

  it('looks at the disk again before each task', () => {
    const s = fake({ free: 50 * GB, frees: 60 * GB })
    call(s.sys, [limit, { ...limit, name: 'second' }], ['run'])
    expect(s.ran).toEqual(['trees'])
  })

  it('a failed task does not stop the next one, and the run exits 2', () => {
    const s = fake({ code: 7 })
    const r = call(s.sys, [limit, always], ['run'])
    expect(s.ran).toEqual(['trees', 'always'])
    expect(r.code).toBe(2)
    expect(r.text).toContain('trees: failed with exit 7')
  })

  it('--dry-run says what would run and runs and saves nothing', () => {
    const s = fake()
    expect(call(s.sys, [limit], ['run', '--dry-run']).text).toContain('trees: would run as devuser in /home/devuser/app: just prune-worktrees --idle 6h')
    expect(s.ran).toEqual([])
    expect(s.state.size).toBe(0)
  })

  it('names limit the run; --force ignores when but needs a name; a wrong name or option is a usage error', () => {
    const s = fake({ free: 200 * GB })
    expect(call(s.sys, [limit, always], ['run', 'trees']).code).toBe(0)
    expect(s.ran).toEqual([])
    call(s.sys, [limit, always], ['run', 'trees', '--force'])
    expect(s.ran).toEqual(['trees'])
    for (const bad of [['run', '--force'], ['run', 'nope'], ['run', '--all']]) expect(call(s.sys, [limit], bad).code).toBe(3)
  })

  it('a missing dir skips the task and clears an old failure; a missing user fails', () => {
    const s = fake({ code: 1 })
    call(s.sys, [limit], ['run'])
    expect(s.state.size).toBe(1)
    s.f.dir = false
    expect(call(s.sys, [limit], ['run']).code).toBe(0)
    expect(s.ran).toEqual(['trees'])
    expect(s.state.size).toBe(0)
    expect(call(fake({ user: false }).sys, [limit], ['run']).text).toContain('no user devuser')
  })

  it('another running task: skipped, and the last result stays', () => {
    const s = fake({ code: LOCKED })
    expect(call(s.sys, [limit], ['run']).code).toBe(0)
    expect(s.state.size).toBe(0)
  })

  it('a manifest without tasks fails', () => {
    const out = new Output(() => {})
    expect(makeNode(fake().sys).commands!.run.run([], { manifest: {}, out } as unknown as NodeCommandContext)).toBe(2)
  })
})

describe('cleanup check (alerts and daily report)', () => {
  it('nothing before the first run; a failure stays until a good run', () => {
    const s = fake({ code: 3, frees: 100 * GB })
    expect(call(s.sys, [limit], 'check')).toEqual({ code: 0, text: '' })
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], 'check').text).toContain('cleanup (trees): the last run failed with exit 3')
    s.f.code = 0
    call(s.sys, [limit], ['run', 'trees', '--force'])
    expect(call(s.sys, [limit], 'check').code).toBe(0)
  })

  it('warns when it ran and the disk is still low, but not when the disk filled again later', () => {
    const s = fake({ frees: GB })
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], 'check').text).toContain('it ran, but / still has less than 90 GB free')
    s.f.free = 95 * GB
    expect(call(s.sys, [limit], 'check').code).toBe(0)
    const t = fake({ frees: 60 * GB })
    call(t.sys, [limit], ['run'])
    t.f.free = 80 * GB
    expect(call(t.sys, [limit], 'check').code).toBe(0)
  })

  it('list shows if a task is due and its last result', () => {
    const s = fake({ code: 124 })
    expect(call(s.sys, [limit], ['list']).text).toContain('trees (devuser): due; never ran')
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], ['list']).text).toContain('stopped at its time limit (3600 seconds)')
  })
})

describe('taskArgv', () => {
  it('never starts the command as root: runuser comes before the shell', () => {
    const a = taskArgv(limit, { home: '/home/devuser', shell: '/usr/sbin/nologin' })
    expect(a.indexOf('runuser')).toBeLessThan(a.indexOf('env'))
    expect(a.slice(a.indexOf('runuser'), a.indexOf('runuser') + 4)).toEqual(['runuser', '-u', 'devuser', '--'])
    expect(a.at(-5)).toBe('/bin/sh')
  })

  it('the shell part runs the command in the directory, with quotes, and returns its exit code', () => {
    const dir = mkdtempSync(join(tmpdir(), "clean up's-"))
    try {
      mkdirSync(join(dir, 'x'))
      const a = taskArgv({ ...always, dir, run: `printf '%s|' "a b" *; exit 5` }, { home: dir, shell: '/bin/bash' })
      const r = spawnSync('env', a.slice(a.indexOf('env') + 1), { encoding: 'utf-8' })
      expect(r.stdout).toBe('a b|x|')
      expect(r.status).toBe(5)
      const gone = taskArgv({ ...always, dir: join(dir, 'gone'), run: 'echo ran' }, { home: dir, shell: '/bin/bash' })
      const g = spawnSync('env', gone.slice(gone.indexOf('env') + 1), { encoding: 'utf-8' })
      expect(g.stdout).toBe('')
      expect(g.status).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('notDue: no when is always due', () => {
    expect(notDue(undefined, { diskFree: 0 })).toEqual([])
  })
})
