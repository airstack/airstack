// Built-in cleanup plugin: runs your own cleanup commands on a machine, one schedule for all of them. docs/CLEANUP.md
//
// Config schema (under plugins in machines/<m>.yaml; machine scope):
//   airstack/cleanup:
//     schedule: "0 * * * *"              # when to look at the tasks (cron, or "4:00 AM") (required)
//     tasks:
//       app-worktrees:                   # task name: [a-z0-9-]
//         user: devuser                  # runs as this account (required; root is refused)
//         dir: /home/devuser/app         # working directory; a missing one skips the task (required)
//         run: just prune-worktrees      # shell command (required)
//         when:                          # optional: no `when` = run on every schedule
//           disk: { freeBelow: 90GB }    # only when / has less free space than this
//         timeout: 45m                   # optional, default 1h
//
// `when` holds conditions and ALL of them must be true. Unknown keys fail, so a new condition
// (a percentage, every: 24h, inodes, …) can be added later without changing what old files mean.
//
// Hooks:
//   pre-stage: CLEANUP_TASKS (base64 JSON) into the machine manifest (/etc/airstack/stacks/*.env,
//              root-owned). The node command reads the tasks only from there.
//   stage:     /etc/cron.d/<project>_cleanup_tasks
//
// Node commands (airstack machine plugin airstack/cleanup <command>): list, run (node.ts).

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseScheduleTime } from '../../lib/schedule-time.js'
import type { DeployContext, Plugin } from '../../types.js'
import { node } from './node.js'
import { encodeTasks, type CleanupTask, type When } from './tasks.js'

export { node }

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/
const TASK_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const CRON_RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]
const DEFAULT_TIMEOUT_S = 3600

export interface CleanupConfig {
  schedule: string
  tasks: CleanupTask[]
}

type Raw = Record<string, unknown>

function mapping(raw: unknown, where: string, known: string[]): Raw {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`[cleanup] ${where} must be a mapping (keys: ${known.join(', ')})`)
  for (const k of Object.keys(raw)) if (!known.includes(k)) throw new Error(`[cleanup] ${where}: unknown key '${k}' (keys: ${known.join(', ')})`)
  return raw as Raw
}

/** "90GB" -> bytes. 1 GB = 1024 MB, the same as DISK_FREE_MIN_GB of host_alerter. */
export function parseSize(raw: unknown, where: string): number {
  const m = String(raw).trim().match(/^(\d+)\s*(MB|GB|TB)$/i)
  if (!m || Number(m[1]) === 0) throw new Error(`[cleanup] ${where} must be a size such as 90GB (MB, GB or TB), got '${String(raw)}'`)
  return Number(m[1]) * 1024 ** { MB: 2, GB: 3, TB: 4 }[m[2].toUpperCase() as 'MB' | 'GB' | 'TB']
}

/** Cron rejects a file with a bad line and nothing tells you, so check every field here. */
function isCron(s: string): boolean {
  const fields = s.split(/[ \t]+/)
  return fields.length === 5 && fields.every((f, i) => f.split(',').every((part) => {
    const m = part.match(/^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/)
    if (!m) return false
    const [lo, hi] = CRON_RANGES[i]
    const a = m[1] === undefined ? lo : Number(m[1])
    const b = m[2] === undefined ? a : Number(m[2])
    return a >= lo && b <= hi && a <= b && m[3] !== '0' && m[3] !== '00'
  }))
}

function parseSchedule(s: string): string {
  if (isCron(s)) return s
  // No time zone here: cron on Ubuntu 24.04 ignores CRON_TZ, so the time is the machine's time.
  if (/^\d{1,2}:\d{2}(\s*[AP]M)?$/i.test(s)) return parseScheduleTime(s, '[cleanup] schedule').cronExpr
  throw new Error(`[cleanup] schedule must be a cron expression of 5 number fields ("0 * * * *") or a daily time in the machine's timezone ("4:00 AM"), got '${s}'`)
}

function parseTimeout(raw: unknown, where: string): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_S
  const m = String(raw).match(/^(\d+)([smh])$/)
  const s = m ? Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as 's' | 'm' | 'h'] : 0
  if (s < 1 || s > 86_400) throw new Error(`[cleanup] ${where} must be a time such as 45m (s, m or h; at most 24h), got '${String(raw)}'`)
  return s
}

function parseWhen(raw: unknown, where: string): When | undefined {
  if (raw === undefined) return undefined
  const when = mapping(raw, where, ['disk'])
  if (when.disk === undefined) throw new Error(`[cleanup] ${where} is empty: add a condition (disk), or remove it to run on every schedule`)
  const disk = mapping(when.disk, `${where}.disk`, ['freeBelow'])
  if (disk.freeBelow === undefined) throw new Error(`[cleanup] ${where}.disk.freeBelow is required, e.g. freeBelow: 90GB`)
  return { disk: { freeBelow: parseSize(disk.freeBelow, `${where}.disk.freeBelow`) } }
}

function text(raw: unknown, where: string, example: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) throw new Error(`[cleanup] ${where} is required, e.g. ${example}`)
  return raw.trim()
}

export function parseConfig(raw: unknown): CleanupConfig {
  const obj = mapping(raw ?? {}, 'the plugin config', ['schedule', 'tasks'])
  const schedule = parseSchedule(text(obj.schedule, 'schedule', '"0 * * * *" or "4:00 AM"'))
  const rawTasks = obj.tasks
  if (typeof rawTasks !== 'object' || rawTasks === null || Array.isArray(rawTasks) || Object.keys(rawTasks).length === 0) {
    throw new Error('[cleanup] tasks is required: a mapping of task name to { user, dir, run }')
  }
  const tasks = Object.entries(rawTasks as Raw).map(([name, v]): CleanupTask => {
    const where = `tasks.${name}`
    if (!TASK_RE.test(name)) throw new Error(`[cleanup] ${where}: a task name has a-z, 0-9 and '-' only (at most 40 characters)`)
    const t = mapping(v, where, ['user', 'dir', 'run', 'when', 'timeout'])
    const user = text(t.user, `${where}.user`, 'user: devuser')
    if (!USER_RE.test(user)) throw new Error(`[cleanup] ${where}.user: '${user}' is not a valid user name`)
    if (user === 'root') throw new Error(`[cleanup] ${where}.user: root is not allowed (a task runs code from a user's folder)`)
    const dir = text(t.dir, `${where}.dir`, 'dir: /home/devuser/app')
    if (!dir.startsWith('/') || /[\r\n]/.test(dir)) throw new Error(`[cleanup] ${where}.dir must be an absolute path, got '${dir}'`)
    const when = parseWhen(t.when, `${where}.when`)
    return {
      name, user, dir,
      run: text(t.run, `${where}.run`, 'run: just prune-worktrees'),
      ...(when ? { when } : {}),
      timeoutS: parseTimeout(t.timeout, `${where}.timeout`),
    }
  })
  return { schedule, tasks }
}

/** Unwise but valid choices: warn, do not fail. */
export function configWarnings(config: CleanupConfig, ctx: Pick<DeployContext, 'config'>): string[] {
  const out: string[] = []
  const host = ctx.config.host
  const known = new Set([...(host.devUsers ?? []), host.brewOwner, host.sudoUser].filter(Boolean))
  for (const t of config.tasks) {
    if (!known.has(t.user)) out.push(`[cleanup] tasks.${t.name}.user: '${t.user}' is not in host.users.dev, brewOwner or sudo. Check the name.`)
  }
  const plugins = (ctx.config.plugins ?? {}) as Record<string, { crons?: Record<string, unknown> } | undefined>
  const crons = { ...(plugins['airstack/cron']?.crons ?? {}), ...(plugins.cron?.crons ?? {}) }
  if (!crons.host_alerter) out.push('[cleanup] no host_alerter cron: a failed task sends no alert. Add crons.host_alerter under plugins.airstack/cron (docs/CLEANUP.md).')
  if (!plugins['airstack/cron'] && !plugins.cron) out.push('[cleanup] no airstack/cron plugin: nothing rotates logs/cleanup.log.')
  return out
}

const cronName = (ctx: DeployContext) => `${ctx.config.stack.projectName}_cleanup_tasks`

async function preStageHook(ctx: DeployContext, raw: unknown): Promise<void> {
  const config = parseConfig(raw)
  ctx.manifest.entries.CLEANUP_TASKS = encodeTasks(config.tasks)
  ctx.registeredFiles.hostFiles.push(`/etc/cron.d/${cronName(ctx)}`)
  for (const w of configWarnings(config, ctx)) ctx.errors.push({ phase: 'pre-stage', fatal: false, message: w })
}

export function cronFile(config: CleanupConfig, installDir: string): string {
  return [
    '# Generated by airstack — DO NOT EDIT',
    `${config.schedule} root /usr/local/bin/airstack machine plugin airstack/cleanup run >> ${installDir}/logs/cleanup.log 2>&1`,
    '',
  ].join('\n')
}

async function stageHook(ctx: DeployContext, raw: unknown): Promise<void> {
  const dir = join(ctx.deployDir, 'etc', 'cron.d')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, cronName(ctx)), cronFile(parseConfig(raw), ctx.config.stack.installDir))
}

export function register(config: unknown): Plugin {
  parseConfig(config) // a bad block fails `fleet check` and deploy before anything runs
  return {
    name: 'cleanup',
    scope: 'machine',
    hooks: { 'pre-stage': preStageHook, stage: stageHook },
  }
}
