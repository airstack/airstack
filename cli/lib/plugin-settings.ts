/**
 * plugin-settings.ts — required settings in a built-in plugin's config block.
 *
 * A setting that changes a machine (a memory limit, a port, a network mode, a retention period) has
 * no default in airstack code (issues #13, #15). If airstack changed such a default, every machine
 * that relied on it would change on its next deploy. The fleet config sets the value; the templates
 * (`airstack init`, examples/fleet) write it. A missing value throws, so `fleet check` and deploy
 * fail with a line that names the plugin key.
 *
 * Same rule as image versions (images.ts requireImage).
 */

const WHY = 'airstack has no default for it, so an airstack update never changes this machine'

function missing(plugin: string, key: string, what: string): Error {
  return new Error(`[${plugin}] ${key} is required: ${what}. ${WHY}`)
}

function isUnset(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
}

/** A string or number setting, returned as a trimmed string. `what` describes it with an example. */
export function requireSetting(plugin: string, key: string, value: unknown, what: string): string {
  if (isUnset(value)) throw missing(plugin, key, what)
  if (typeof value !== 'string' && typeof value !== 'number') throw new Error(`[${plugin}] ${key} must be a string or a number`)
  return String(value).trim()
}

/** A true/false setting. */
export function requireBoolean(plugin: string, key: string, value: unknown, what: string): boolean {
  if (isUnset(value)) throw missing(plugin, key, what)
  if (typeof value !== 'boolean') throw new Error(`[${plugin}] ${key} must be true or false`)
  return value
}

/** A whole number from `min` up. */
export function requireInt(plugin: string, key: string, value: unknown, what: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (isUnset(value)) throw missing(plugin, key, what)
  const n = typeof value === 'number' ? value : /^\d+$/.test(String(value).trim()) ? Number(value) : NaN
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`[${plugin}] ${key} must be a whole number from ${min} to ${max}`)
  return n
}

/** A Docker memory size: 128M, 1G, 512m, 1.5g, or a byte count. */
export function requireMemory(plugin: string, key: string, value: unknown, what: string): string {
  const v = requireSetting(plugin, key, value, what)
  if (!/^\d+(\.\d+)?[bkmgBKMG]?$/.test(v)) throw new Error(`[${plugin}] ${key} "${v}" is not a memory size (e.g. 128M or 1G)`)
  return v
}

/** A Docker CPU limit: 0.5, 1, 2. */
export function requireCpus(plugin: string, key: string, value: unknown, what: string): string {
  const v = requireSetting(plugin, key, value, what)
  if (!/^\d+(\.\d+)?$/.test(v) || Number(v) <= 0) throw new Error(`[${plugin}] ${key} "${v}" is not a CPU count (e.g. 0.5 or 2)`)
  return v
}
