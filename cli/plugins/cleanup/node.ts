/**
 * node.ts — the cleanup plugin's node commands and check (airstack machine plugin airstack/cleanup …).
 *
 *   list   the tasks, whether each is due now, and its last result (reads only)
 *   run    run every task that is due (the cron calls this). --dry-run: say what would run.
 *          run <task>… limits it to those tasks. --force: run them even when they are not due.
 *
 * Tasks run one after the other, as their user, through the user's login shell (so Homebrew tools
 * and the like are on PATH), at low CPU and disk priority, with a time limit. A task that fails does
 * not stop the next one. Settings come from the machine manifest only (root-owned).
 */

import { spawnSync } from 'node:child_process'
import { statfsSync, statSync } from 'node:fs'
import { readState, writeState } from '../../node/state.js'
import { EXIT } from '../../lib/output.js'
import type { NodeCommandContext, PluginNodeModule } from '../../types.js'
import { decodeTasks, notDue, size, type CleanupTask } from './tasks.js'

export const REF = 'airstack/cleanup'
const STATE_DIR = '/var/lib/airstack/cleanup'
/** One cleanup task at a time on a machine, whoever starts it. /run is root's, so no user can hold it. */
const LOCK = '/run/airstack-cleanup.lock'
export const LOCKED = 201

/** The last finished run of one task. */
export interface LastRun { at: string; code: number; /** free bytes on / after it */ free: number }

/** The system calls the commands make. Tests replace them. */
export interface CleanupSys {
  passwd(user: string): { home: string; shell: string } | undefined
  isDir(path: string): boolean
  diskFree(): number
  /** Runs the task, its output goes to ours. Exit code; 124 = time limit, LOCKED = another one runs. */
  exec(task: CleanupTask, pw: { home: string; shell: string }): number
  readState(name: string): string | undefined
  writeState(name: string, text: string | undefined): boolean
  now(): Date
}

/**
 * argv for one task. The command and its directory travel in the environment, so no shell has to
 * quote them. The login shell only starts bash, which then goes to the directory and runs the command.
 */
export function taskArgv(task: CleanupTask, pw: { home: string; shell: string }): string[] {
  const sh = /(^|\/)(bash|zsh|ksh|mksh|sh|dash|fish)$/.test(pw.shell) ? pw.shell : '/bin/sh'
  return [
    'flock', '-n', '-o', '-E', String(LOCKED), LOCK,
    'timeout', '-k', '30', String(task.timeoutS),
    'nice', '-n', '19', 'ionice', '-c', '3',
    'runuser', '-u', task.user, '--',
    'env', '-i', `HOME=${pw.home}`, `USER=${task.user}`, `LOGNAME=${task.user}`, `SHELL=${sh}`, 'TERM=dumb', 'NO_COLOR=1',
    'PATH=/usr/local/bin:/usr/bin:/bin', `AIRSTACK_TASK_DIR=${task.dir}`, `AIRSTACK_TASK_RUN=${task.run}`,
    sh, '-l', '-i', '-c', `exec /bin/bash -c 'cd -- "$AIRSTACK_TASK_DIR" && eval "$AIRSTACK_TASK_RUN"'`,
  ]
}

export const realSys: CleanupSys = {
  passwd(user) {
    const r = spawnSync('getent', ['passwd', user], { encoding: 'utf-8' })
    const f = (r.stdout ?? '').trim().split(':')
    return r.status === 0 && f.length >= 7 && f[5] ? { home: f[5], shell: f[6] || '/bin/sh' } : undefined
  },
  isDir(path) {
    try { return statSync(path).isDirectory() } catch { return false }
  },
  diskFree() {
    const s = statfsSync('/')
    return s.bavail * s.bsize
  },
  exec(task, pw) {
    const [cmd, ...args] = taskArgv(task, pw)
    return spawnSync(cmd, args, { cwd: '/', stdio: ['ignore', 'inherit', 'inherit'] }).status ?? 1
  },
  readState: (name) => readState(STATE_DIR, name),
  writeState: (name, text) => writeState(STATE_DIR, name, text),
  now: () => new Date(),
}

function lastRun(sys: CleanupSys, name: string): LastRun | undefined {
  try {
    const v = JSON.parse(sys.readState(name) ?? '') as LastRun
    return typeof v.code === 'number' ? v : undefined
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

function reason(code: number, t: CleanupTask): string {
  if (code === 124) return `stopped at its time limit (${t.timeoutS} seconds)`
  // timeout -k gives 137 too, when the command ignored the first signal
  if (code === 137) return 'was killed (time limit or out of memory)'
  return `failed with exit ${code}`
}

function runTask(sys: CleanupSys, ctx: NodeCommandContext, t: CleanupTask, opts: { dryRun: boolean; force: boolean }): void {
  const { out } = ctx
  const before = sys.diskFree()
  const wait = opts.force ? [] : notDue(t.when, { diskFree: before })
  if (wait.length) { out.info(`     ${t.name}: not due (${wait.join('; ')})`); return }
  if (!sys.isDir(t.dir)) {
    out.info(`     ${t.name}: skipped, ${t.dir} does not exist`)
    if (!opts.dryRun) sys.writeState(t.name, undefined) // the folder is gone, so an old failure is too
    return
  }
  if (opts.dryRun) { out.ok(`${t.name}: would run as ${t.user} in ${t.dir}: ${t.run}`); return }
  const save = (code: number, free: number) => {
    const r: LastRun = { at: sys.now().toISOString(), code, free }
    if (!sys.writeState(t.name, JSON.stringify(r))) out.warn(`${t.name}: could not save the result in ${STATE_DIR}`)
  }
  const pw = sys.passwd(t.user)
  if (!pw) { out.fail(`${t.name}: no user ${t.user} on this machine`); save(1, before); return }
  out.info(`     ${t.name}: starts as ${t.user} (/ has ${size(before)} free)`)
  const code = sys.exec(t, pw)
  if (code === LOCKED) { out.info(`     ${t.name}: skipped, another cleanup task runs now`); return }
  const after = sys.diskFree()
  save(code, after)
  const space = `/ has ${size(after)} free now, ${after >= before ? `${size(after - before)} more` : `${size(before - after)} less`} than before`
  if (code === 0) out.ok(`${t.name}: done (${space})`)
  else out.fail(`${t.name}: ${reason(code, t)} (${space})`)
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
            const wait = notDue(t.when, { diskFree })
            const last = lastRun(sys, t.name)
            const due = wait.length ? `not due (${wait.join('; ')})` : 'due'
            const was = !last ? 'never ran' : `last run ${last.at}: ${last.code === 0 ? 'ok' : reason(last.code, t)}`
            ctx.out.info(`${t.name} (${t.user}): ${due}; ${was}`)
            ctx.out.info(`     ${t.dir}: ${t.run}`)
          }
          return EXIT.OK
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
    // Reads the saved results only. Line texts stay the same between runs: host_alerter sends a new
    // alert when a text changes.
    check(ctx) {
      const tasks = load(ctx)
      if (!tasks) return
      const diskFree = sys.diskFree()
      for (const t of tasks) {
        const last = lastRun(sys, t.name)
        if (!last) continue
        if (last.code !== 0) {
          ctx.out.fail(`cleanup (${t.name}): the last run ${reason(last.code, t)}`)
          ctx.out.next(`airstack machine plugin ${REF} run ${t.name} --force`)
        } else if (t.when?.disk && last.free < t.when.disk.freeBelow && diskFree < t.when.disk.freeBelow) {
          ctx.out.warn(`cleanup (${t.name}): it ran, but / still has less than ${size(t.when.disk.freeBelow)} free`)
        } else ctx.out.ok(`cleanup (${t.name}): the last run was ok`)
      }
    },
  }
}

export const node: PluginNodeModule = makeNode()
