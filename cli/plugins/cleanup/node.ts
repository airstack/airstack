/**
 * node.ts — the cleanup plugin's node commands and check (airstack machine plugin airstack/cleanup …).
 *
 *   list   the tasks, whether each is due now, and its last result (reads only)
 *   run    run every task that is due (the cron calls this). --dry-run: say what would run.
 *          run <task>… limits it to those tasks. --force: run them even when they are not due.
 *
 * Each task is a transient systemd service (systemd-run), one after the other. systemd starts it as the
 * task's user with no terminal and a clean environment, and at the time limit it stops every process
 * of the task, also one that ignores the signal or left the session. The service name is fixed, so
 * only one task runs on a machine at a time. Settings come from the machine manifest only (root-owned).
 */

import { spawnSync } from 'node:child_process'
import { statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT_ENV } from '../../node/root-env.js'
import { readState, writeState } from '../../node/state.js'
import { EXIT } from '../../lib/output.js'
import type { NodeCommandContext, PluginNodeModule } from '../../types.js'
import { SHIM_SUBDIR } from '../pmg/node.js'
import { decodeTasks, notDue, problem, size, type CleanupTask } from './tasks.js'

export const REF = 'airstack/cleanup'
export const UNIT = 'airstack-cleanup'
const STATE_DIR = '/var/lib/airstack/cleanup'

/** ok; failed (with an exit code); timeout; busy: another task runs; no-start: systemd did not start it. */
export type Result = { kind: 'ok' } | { kind: 'timeout' } | { kind: 'busy' } | { kind: 'failed'; code: number } | { kind: 'no-start'; why: string }

/** What the last scheduled look or run saw. The check reads only this, so its lines change at most once per schedule. */
export interface Saved {
  /** The last finished run. Absent: never ran. */
  at?: string
  /** Why that run failed. Absent: it was good. */
  failed?: string
  /** Free bytes on /, and whether the task was due, at the last look. */
  free: number
  due: boolean
  noDir?: boolean
}

/** The system calls the commands make. Tests replace them. */
export interface CleanupSys {
  passwd(user: string): { uid: number; home: string } | undefined
  isDir(path: string): boolean
  diskFree(): number
  exec(task: CleanupTask, home: string, log: string): Result
  readState(name: string): string | undefined
  writeState(name: string, text: string | undefined): boolean
  now(): Date
}

/**
 * systemd-run arguments for one task. The command and its directory travel in the environment, and
 * the script reads them with printenv: systemd expands '$' in arguments, so there is none.
 * No login shell: its startup files can do anything (start another shell, wait for a terminal) and
 * differ per user. PATH is fixed instead: pmg's shims, the user's own tools, Homebrew, the system.
 */
export function taskArgs(task: CleanupTask, home: string, log: string): string[] {
  const path = [join(home, SHIM_SUBDIR), join(home, '.local/bin'), '/home/linuxbrew/.linuxbrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':')
  return [
    `--unit=${UNIT}`, '--wait', '--collect', '--service-type=exec', `--uid=${task.user}`,
    `--property=RuntimeMaxSec=${task.timeoutS}`, '--property=TimeoutStopSec=30', '--property=KillMode=control-group',
    '--property=Nice=19', '--property=IOSchedulingClass=idle',
    '--property=StandardInput=null', `--property=StandardOutput=append:${log}`, `--property=StandardError=append:${log}`,
    `--setenv=PATH=${path}`, '--setenv=TERM=dumb', '--setenv=NO_COLOR=1',
    `--setenv=AIRSTACK_TASK_DIR=${task.dir}`, `--setenv=AIRSTACK_TASK_RUN=${task.run}`,
    '/bin/bash', '-c', 'cd -- "`printenv AIRSTACK_TASK_DIR`" && eval "`printenv AIRSTACK_TASK_RUN`"',
  ]
}

/** systemd-run's own messages (the task's output is in the log) and exit code -> the result. */
export function parseResult(code: number, err: string): Result {
  const m = err.match(/Finished with result: ([\w-]+)/)
  if (!m) {
    if (/already (loaded|exists)|has a fragment file/.test(err)) return { kind: 'busy' }
    return { kind: 'no-start', why: err.trim().split('\n').pop()?.slice(0, 200) || `systemd-run exit ${code}` }
  }
  if (m[1] === 'timeout') return { kind: 'timeout' }
  return m[1] === 'success' && code === 0 ? { kind: 'ok' } : { kind: 'failed', code: code || 1 }
}

export const realSys: CleanupSys = {
  passwd(user) {
    const r = spawnSync('getent', ['passwd', user], { encoding: 'utf-8', env: ROOT_ENV })
    const f = (r.stdout ?? '').trim().split(':')
    return r.status === 0 && f.length >= 7 && f[5] ? { uid: Number(f[2]), home: f[5] } : undefined
  },
  isDir(path) {
    try { return statSync(path).isDirectory() } catch { return false }
  },
  diskFree() {
    const s = statfsSync('/')
    return s.bavail * s.bsize
  },
  exec(task, home, log) {
    const r = spawnSync('systemd-run', taskArgs(task, home, log), { encoding: 'utf-8', env: ROOT_ENV, stdio: ['ignore', 'pipe', 'pipe'] })
    return parseResult(r.status ?? 1, `${r.stdout ?? ''}\n${r.stderr ?? ''}${r.error ? String(r.error) : ''}`)
  },
  readState: (name) => readState(STATE_DIR, name),
  writeState: (name, text) => writeState(STATE_DIR, name, text),
  now: () => new Date(),
}

function saved(sys: CleanupSys, name: string): Saved | undefined {
  try {
    const v = JSON.parse(sys.readState(name) ?? '') as Saved
    return typeof v.free === 'number' ? v : undefined
  } catch {
    return undefined
  }
}

/** The tasks of the manifest, or undefined after a fail line. */
function load(ctx: NodeCommandContext): CleanupTask[] | undefined {
  try {
    return decodeTasks(ctx.manifest.CLEANUP_TASKS ?? '')
  } catch {
    ctx.out.fail(`${REF}: no readable tasks in the machine manifest (CLEANUP_TASKS). Deploy the machine.`)
    return undefined
  }
}

const logFile = (ctx: NodeCommandContext) => join(ctx.unit.dir, 'logs', 'cleanup.log')
const notRun = (why: string) => `this airstack does not run it: ${why}. Deploy the machine with the same airstack version`

function runTask(sys: CleanupSys, ctx: NodeCommandContext, t: CleanupTask, opts: { dryRun: boolean; force: boolean }): void {
  const { out } = ctx
  const bad = problem(t)
  if (bad) { out.fail(`${t?.name ?? 'task'}: ${notRun(bad)}`); return }
  const before = sys.diskFree()
  const last = saved(sys, t.name)
  const save = (s: Omit<Saved, 'free'> & { free?: number }) => {
    if (opts.dryRun) return
    if (!sys.writeState(t.name, JSON.stringify({ free: before, ...s }))) out.warn(`${t.name}: could not save the result in ${STATE_DIR}`)
  }
  const wait = notDue(t.when, { diskFree: before })
  const noDir = !sys.isDir(t.dir)
  if (noDir) {
    out.warn(`${t.name}: skipped, ${t.dir} does not exist`)
    save({ due: wait.length === 0, noDir })
    return
  }
  if (wait.length && !opts.force) {
    out.info(`     ${t.name}: not due (${wait.join('; ')})`)
    save({ at: last?.at, failed: last?.failed, due: false })
    return
  }
  if (opts.dryRun) { out.ok(`${t.name}: would run as ${t.user} in ${t.dir}: ${t.run}`); return }
  const failed = (why: string, free = before) => save({ at: sys.now().toISOString(), failed: why, free, due: true })
  const pw = sys.passwd(t.user)
  if (!pw || pw.uid === 0) {
    const why = pw ? `${t.user} is root` : `no user ${t.user} on this machine`
    out.fail(`${t.name}: ${why}`)
    failed(why)
    return
  }
  out.info(`     ${t.name}: starts as ${t.user} (/ has ${size(before)} free). Output: ${logFile(ctx)}`)
  const r = sys.exec(t, pw.home, logFile(ctx))
  if (r.kind === 'busy') { out.info(`     ${t.name}: skipped, another cleanup task runs now (systemctl status ${UNIT})`); return }
  if (r.kind === 'no-start') {
    out.fail(`${t.name}: did not start: ${r.why}`)
    failed('did not start')
    return
  }
  const after = sys.diskFree()
  const space = `/ has ${size(after)} free now, ${after >= before ? `${size(after - before)} more` : `${size(before - after)} less`} than before`
  if (r.kind === 'ok') {
    out.ok(`${t.name}: done (${space})`)
    save({ at: sys.now().toISOString(), free: after, due: notDue(t.when, { diskFree: after }).length === 0 })
    return
  }
  const why = r.kind === 'timeout' ? `stopped at its time limit (${t.timeoutS} seconds)` : `failed with exit ${r.code}`
  out.fail(`${t.name}: ${why} (${space})`)
  failed(why, after)
}

export function makeNode(sys: CleanupSys = realSys): PluginNodeModule {
  return {
    commands: {
      list: {
        description: 'the tasks, which are due now, and the last result (reads only)',
        run(_args, ctx) {
          const tasks = load(ctx)
          if (!tasks) return EXIT.FAIL
          const diskFree = sys.diskFree()
          for (const t of tasks) {
            const bad = problem(t)
            if (bad) { ctx.out.fail(`${t?.name ?? 'task'}: ${notRun(bad)}`); continue }
            const wait = notDue(t.when, { diskFree })
            const last = saved(sys, t.name)
            const due = !sys.isDir(t.dir) ? 'skipped, its dir does not exist' : wait.length ? `not due (${wait.join('; ')})` : 'due'
            ctx.out.info(`${t.name} (${t.user}): ${due}; ${last?.at ? `last run ${last.at}: ${last.failed ?? 'ok'}` : 'never ran'}`)
            ctx.out.info(`     ${t.dir}: ${t.run}`)
          }
          return ctx.out.code()
        },
      },
      run: {
        description: 'run the tasks that are due. [task…] --dry-run --force',
        run(args, ctx) {
          const tasks = load(ctx)
          if (!tasks) return EXIT.FAIL
          const names = args.filter((a) => !a.startsWith('--'))
          const bad = args.find((a) => a.startsWith('--') && a !== '--dry-run' && a !== '--force') ?? names.find((n) => !tasks.some((t) => t.name === n))
          if (bad) { ctx.out.fail(`${REF} run: unknown option or task '${bad}' (tasks: ${tasks.map((t) => t.name).join(', ')})`); return EXIT.USAGE }
          const force = args.includes('--force')
          if (force && names.length === 0) { ctx.out.fail(`${REF} run: --force needs the task names`); return EXIT.USAGE }
          ctx.out.info(`${sys.now().toISOString()} cleanup: / has ${size(sys.diskFree())} free`)
          for (const t of tasks) if (!names.length || names.includes(t.name)) runTask(sys, ctx, t, { dryRun: args.includes('--dry-run'), force })
          return ctx.out.code()
        },
      },
    },
    check(ctx) {
      const tasks = load(ctx)
      if (!tasks) return
      for (const t of tasks) {
        const bad = problem(t)
        const title = `cleanup (${t?.name ?? 'task'})`
        if (bad) { ctx.out.fail(`${title}: ${notRun(bad)}`); continue }
        const last = saved(sys, t.name)
        if (!last) continue
        if (last.noDir) ctx.out.warn(`${title}: skipped, ${t.dir} does not exist. Fix dir, or remove the task`)
        else if (last.failed && last.due) {
          ctx.out.fail(`${title}: the last run ${last.failed}`)
          ctx.out.next(`airstack machine plugin ${REF} run ${t.name} --force`)
        } else if (last.failed) ctx.out.ok(`${title}: not due (the last run ${last.failed})`)
        else if (last.at && last.due && t.when?.disk) ctx.out.warn(`${title}: it ran, but / still has less than ${size(t.when.disk.freeBelow)} free`)
        else if (last.at) ctx.out.ok(`${title}: the last run was ok`)
      }
    },
  }
}

export const node: PluginNodeModule = makeNode()
