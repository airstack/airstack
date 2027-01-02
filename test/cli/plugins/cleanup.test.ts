import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Output } from '../../../cli/lib/output'
import { configWarnings, cronFile, parseConfig, parseSize, register } from '../../../cli/plugins/cleanup/index'
import { makeNode, parseResult, taskArgs, type CleanupSys, type Result } from '../../../cli/plugins/cleanup/node'
import { decodeTasks, encodeTasks, notDue, type CleanupTask } from '../../../cli/plugins/cleanup/tasks'
import type { DeployContext, NodeCommandContext } from '../../../cli/types'

const GB = 1024 ** 3
const task = { user: 'devuser', dir: '/home/devuser/app', run: 'just prune-worktrees --idle 6h' }
const cfg = (over: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({ schedule: '0 * * * *', tasks: { trees: { ...task, ...over } }, ...top })

describe('cleanup plugin config', () => {
  it('parses a task; when is optional; the time limit defaults to 1 hour', () => {
    expect(parseConfig(cfg())).toEqual({ schedule: '0 * * * *', tasks: [{ name: 'trees', ...task, timeoutS: 3600 }] })
    expect(parseConfig(cfg({ when: { disk: { freeBelow: '90GB' } }, timeout: '45m' })).tasks[0]).toMatchObject({ when: { disk: { freeBelow: 90 * GB } }, timeoutS: 2700 })
  })

  it('a clock time becomes a daily cron line', () => {
    expect(parseConfig(cfg({}, { schedule: '4:00 AM' })).schedule).toBe('0 4 * * *')
    for (const ok of ['*/15 * * * *', '5,35 1-5 * * 0-6', '0 4 * * 7']) expect(parseConfig(cfg({}, { schedule: ok })).schedule).toBe(ok)
    // cron drops a file with a bad line and says nothing; a zone is ignored by Ubuntu's cron
    for (const bad of ['hourly', '0 * * * * root rm', '99 * * * *', '0 24 * * *', '*/0 * * * *', '0 * * foo *', '0\n*\n* * *', '5-1 * * * *', '4:00 AM PST', '4:00 AM XYZ']) {
      expect(() => parseConfig(cfg({}, { schedule: bad })), bad).toThrow(/schedule/)
    }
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
      expect(cron).toBe(cronFile(parseConfig(raw), '/srv/airstack/machine'))
      expect(cron).toContain('\n0 * * * * root /usr/local/bin/airstack machine plugin airstack/cleanup run >> /srv/airstack/machine/logs/cleanup.log 2>&1\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

const failed = (code: number): Result => ({ kind: 'failed', why: `failed with exit ${code}` })
function fake(o: { free?: number; result?: Result; frees?: number; uid?: number | null } = {}) {
  const state = new Map<string, string>()
  const ran: string[] = []
  const f = { free: o.free ?? 50 * GB, result: o.result ?? ({ kind: 'ok' } as Result), frees: o.frees ?? 0, dir: true, busy: false, now: '2027-01-01T00:00:00Z', crash: false }
  const sys: CleanupSys = {
    passwd: (u) => (o.uid === null ? undefined : { home: `/home/${u}`, uid: o.uid ?? 1000 }),
    isDir: () => f.dir,
    diskFree: () => f.free,
    busy: () => f.busy,
    exec: (t) => { if (f.crash) throw new Error('killed'); ran.push(t.name); f.free += f.frees; return f.result },
    readState: (n) => state.get(n),
    writeState: (n, t) => { if (t === undefined) state.delete(n); else state.set(n, t); return true },
    now: () => new Date(f.now),
  }
  return { sys, state, ran, f }
}
const limit: CleanupTask = { name: 'trees', ...task, when: { disk: { freeBelow: 90 * GB } }, timeoutS: 3600 }
const always: CleanupTask = { name: 'always', ...task, timeoutS: 60 }
function call(sys: CleanupSys, tasks: CleanupTask[], what: string[] | 'check') {
  const out = new Output(() => {})
  const ctx = { manifest: { CLEANUP_TASKS: encodeTasks(tasks) }, out, unit: { dir: '/srv/airstack/machine' } } as unknown as NodeCommandContext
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
    const s = fake({ result: failed(7) })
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

  it('a missing dir skips the task and warns until it is fixed', () => {
    const s = fake()
    s.f.dir = false
    expect(call(s.sys, [limit], ['run']).text).toContain('warn trees: skipped, /home/devuser/app does not exist')
    expect(s.ran).toEqual([])
    expect(call(s.sys, [limit], 'check').text).toContain('warn cleanup (trees): skipped, /home/devuser/app does not exist')
    s.f.dir = true
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], 'check').text).not.toContain('does not exist')
  })

  it('a missing user, and a user with uid 0 under another name, never run', () => {
    const none = fake({ uid: null })
    expect(call(none.sys, [limit], ['run']).text).toContain('no user devuser')
    const root = fake({ uid: 0 })
    expect(call(root.sys, [limit], ['run']).text).toContain('devuser is root')
    expect([...none.ran, ...root.ran]).toEqual([])
  })

  it('another running task: skipped, and the last result stays', () => {
    const s = fake({ result: failed(3) })
    call(s.sys, [limit], ['run'])
    const before = JSON.parse(s.state.get('trees')!)
    s.f.busy = true
    expect(call(s.sys, [limit], ['run']).text).toContain('another cleanup task runs now')
    s.f.busy = false
    s.f.result = { kind: 'busy' } // it started between the look and the start
    expect(call(s.sys, [limit], ['run']).code).toBe(0)
    expect(JSON.parse(s.state.get('trees')!)).toEqual(before)
  })

  it('airstack is killed during a run: the result is unknown, and that is a failure', () => {
    const s = fake()
    call(s.sys, [limit], ['run'])
    s.f.crash = true
    expect(() => call(s.sys, [limit], ['run'])).toThrow('killed')
    expect(call(s.sys, [limit], 'check').text).not.toContain('did not finish') // it can still be busy
    s.f.now = '2027-01-01T02:00:00Z'
    expect(call(s.sys, [limit], 'check').text).toContain('fail cleanup (trees): the last run did not finish')
    s.f.crash = false
    s.f.frees = 100 * GB
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], 'check').code).toBe(0)
  })

  it('a condition this airstack does not know: the task does not run, and fails', () => {
    const s = fake()
    const odd = [{ when: { every: '24h' } }, { when: { disk: { freeBelow: '20%' } } }, { when: { disk: { freeBelow: 1, path: '/x' } } }, { when: [] }, { when: null }, { when: {} }, { nice: 1 }]
    for (const o of odd) {
      const t = { ...limit, ...o } as unknown as CleanupTask
      for (const what of [['run'], ['run', 'trees', '--force'], ['list'], 'check'] as const) {
        expect(call(s.sys, [t], what as string[] | 'check').text, JSON.stringify(o)).toContain('this airstack does not run it')
      }
    }
    expect(s.ran).toEqual([])
  })

  it('a manifest without tasks fails', () => {
    const out = new Output(() => {})
    expect(makeNode(fake().sys).commands!.run.run([], { manifest: {}, out } as unknown as NodeCommandContext)).toBe(2)
  })
})

describe('cleanup check (alerts and daily report)', () => {
  it('nothing before the first run; a failure stays until a good run', () => {
    const s = fake({ result: failed(3) })
    expect(call(s.sys, [limit], 'check')).toEqual({ code: 0, text: '' })
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], 'check').text).toContain('fail cleanup (trees): the last run failed with exit 3')
    s.f.result = { kind: 'ok' }
    s.f.frees = 100 * GB
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], 'check')).toMatchObject({ code: 0, text: 'ok   cleanup (trees): the last run was ok' })
  })

  it('a failure is no alert any more when the disk has space again', () => {
    const s = fake({ result: failed(3) })
    call(s.sys, [limit], ['run'])
    s.f.free = 200 * GB
    call(s.sys, [limit], ['run'])
    expect(s.ran).toEqual(['trees'])
    expect(call(s.sys, [limit], 'check')).toMatchObject({ code: 0, text: 'ok   cleanup (trees): not due (the last run failed with exit 3)' })
  })

  it('warns when it ran and the disk is still low; the text changes only after a scheduled look', () => {
    const s = fake({ frees: GB })
    call(s.sys, [limit], ['run'])
    const warn = call(s.sys, [limit], 'check').text
    expect(warn).toContain('it ran, but / still has less than 90 GB free')
    s.f.free = 95 * GB
    expect(call(s.sys, [limit], 'check').text).toBe(warn)
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], 'check').code).toBe(0)
  })

  it('list shows if a task is due and its last result', () => {
    const s = fake({ result: { kind: 'failed', why: 'stopped at its time limit (3600 seconds)' } })
    expect(call(s.sys, [limit], ['list']).text).toContain('trees (devuser): due; never ran')
    call(s.sys, [limit], ['run'])
    expect(call(s.sys, [limit], ['list']).text).toContain('stopped at its time limit (3600 seconds)')
  })
})

describe('systemd-run', () => {
  const args = (t: CleanupTask, home = '/home/devuser') => taskArgs(t, home, 'append:/l/cleanup.log')

  it('runs as the user, with a time limit for every process of the task, and no "$" that systemd would expand', () => {
    const a = args({ ...limit, run: 'echo hi' })
    expect(a).toEqual(expect.arrayContaining(['--unit=airstack-cleanup', '--uid=devuser', '--property=RuntimeMaxSec=3600', '--property=KillMode=control-group', '--property=StandardInput=null']))
    expect(a.slice(a.indexOf('/bin/bash')).join(' ')).not.toMatch(/[$%]/)
    expect(a.find((x) => x.startsWith('--setenv=PATH='))).toMatch(/^--setenv=PATH=\/home\/devuser\/\.local\/share\/safedep\/pmg\/bin:/)
  })

  it('the script runs the command in the directory, with quotes, and returns its exit code', () => {
    const dir = mkdtempSync(join(tmpdir(), "clean up's-"))
    try {
      mkdirSync(join(dir, 'x'))
      const sh = (t: CleanupTask) => {
        const a = args(t)
        const env = Object.fromEntries(a.filter((x) => x.startsWith('--setenv=AIRSTACK_')).map((x) => x.slice(9).split(/=([\s\S]*)/).slice(0, 2)))
        const [cmd, ...rest] = a.slice(a.indexOf('/bin/bash'))
        return spawnSync(cmd, rest, { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin', ...env } })
      }
      expect(sh({ ...always, dir, run: `printf '%s|' "a b" *\nexit 5` })).toMatchObject({ stdout: 'a b|x|', status: 5 })
      const gone = sh({ ...always, dir: join(dir, 'gone'), run: 'echo ran' })
      expect(gone.stdout).toBe('')
      expect(gone.status).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the result from systemd-run (real output of systemd 255; the last form is from 259)', () => {
    const p = (result: string, main: string, seconds = 5) => parseResult(`Running as unit: airstack-cleanup.service; invocation ID: 0f29\nFinished with result: ${result}\n${main && `Main processes terminated with: ${main}\n`}Service runtime: 1ms\n`, seconds, 60)
    expect(p('success', 'code=exited/status=0')).toEqual({ kind: 'ok' })
    expect(p('success', 'code=exited, status=0/SUCCESS')).toEqual({ kind: 'ok' })
    expect(p('exit-code', 'code=exited/status=201')).toEqual({ kind: 'failed', why: 'failed with exit 201' })
    expect(p('timeout', 'code=killed/status=TERM', 61)).toEqual({ kind: 'failed', why: 'stopped at its time limit (60 seconds)' })
    // systemctl stop: systemd calls it a success
    expect(p('success', 'code=killed/status=TERM')).toEqual({ kind: 'failed', why: 'was stopped by signal TERM' })
    // the command was done, a process in the background was not
    expect(p('timeout', 'code=exited/status=0', 35)).toEqual({ kind: 'ok', leftovers: true })
    expect(p('timeout', 'code=exited/status=4', 35)).toEqual({ kind: 'failed', why: 'failed with exit 4' })
    expect(p('oom-kill', 'code=killed/status=KILL')).toEqual({ kind: 'failed', why: 'was killed: out of memory' })
    // systemd-run lost its connection while the task still runs
    expect(p('success', '')).toEqual({ kind: 'failed', why: 'ended with an unknown result' })
    expect(parseResult('Failed to start transient service unit: Unit airstack-cleanup.service was already loaded or has a fragment file.\n', 0, 60)).toEqual({ kind: 'busy' })
    const nolog = 'Job for airstack-cleanup.service failed because the control process exited with error code.'
    expect(parseResult(`${nolog}\nSee "systemctl status airstack-cleanup.service" and "journalctl -xeu airstack-cleanup.service" for details.\n`, 0, 60)).toEqual({ kind: 'no-start', why: nolog })
  })

  it('notDue: no when is always due', () => {
    expect(notDue(undefined, { diskFree: 0 })).toEqual([])
  })
})
