/**
 * tasks.ts — the cleanup tasks as deploy writes them and the node reads them.
 *
 * CLEANUP_TASKS in the machine manifest is base64 JSON: one word, so a command with quotes, spaces
 * or line breaks needs no escaping there.
 */

/** Conditions. All of them must be true. */
export interface When {
  /** Free space on /, in bytes. */
  disk?: { freeBelow: number }
}

export interface CleanupTask {
  name: string
  user: string
  dir: string
  run: string
  when?: When
  timeoutS: number
}

export function encodeTasks(tasks: CleanupTask[]): string {
  return Buffer.from(JSON.stringify(tasks), 'utf-8').toString('base64')
}

/**
 * What this airstack does not understand in a task, or undefined. A newer controller can write a
 * condition that an older airstack on the machine does not know: such a task must not run.
 */
export function problem(t: CleanupTask): string | undefined {
  const unknown = (o: object, known: string[]) => Object.keys(o).find((k) => !known.includes(k))
  if (typeof t !== 'object' || t === null) return 'it is not a task'
  for (const k of ['name', 'user', 'dir', 'run'] as const) if (typeof t[k] !== 'string' || !t[k]) return `it has no ${k}`
  if (!Number.isInteger(t.timeoutS) || t.timeoutS < 1) return 'it has no valid time limit'
  let k = unknown(t, ['name', 'user', 'dir', 'run', 'when', 'timeoutS'])
  if (k) return `unknown key '${k}'`
  if (t.when === undefined) return undefined
  if (typeof t.when !== 'object' || t.when === null || Array.isArray(t.when)) return 'unknown form of when'
  k = unknown(t.when, ['disk'])
  if (k) return `unknown condition '${k}'`
  if (typeof t.when.disk !== 'object' || t.when.disk === null) return 'when has no condition'
  k = unknown(t.when.disk, ['freeBelow'])
  if (k) return `unknown condition 'disk.${k}'`
  return typeof t.when.disk.freeBelow === 'number' && t.when.disk.freeBelow > 0 ? undefined : 'unknown form of disk.freeBelow'
}

/** Throws on text that is not a task list. */
export function decodeTasks(value: string): CleanupTask[] {
  const v = JSON.parse(Buffer.from(value, 'base64').toString('utf-8')) as unknown
  if (!Array.isArray(v)) throw new Error('not a list')
  return v as CleanupTask[]
}

/** Bytes -> "93 GB" (whole GB below 10 GB keep one decimal). */
export function size(bytes: number): string {
  const gb = bytes / 1024 ** 3
  return gb >= 10 || Number.isInteger(gb) ? `${Math.floor(gb)} GB` : gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`
}

export interface Facts { diskFree: number }

/** The conditions that are not true now, as text. Empty: the task is due. */
export function notDue(when: When | undefined, facts: Facts): string[] {
  const out: string[] = []
  if (when?.disk && facts.diskFree >= when.disk.freeBelow) out.push(`/ has ${size(facts.diskFree)} free, the limit is ${size(when.disk.freeBelow)}`)
  return out
}
