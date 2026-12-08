/**
 * plugins.ts (node) — which plugins each unit on this machine uses, and their node commands.
 *
 * Deploy writes the unit's plugin refs to its manifest (/etc/airstack/stacks/<project>.env,
 * AIRSTACK_PLUGINS). That file is root-owned, so only a deploy can turn a plugin on here.
 * Only built-in plugins have node code: `airstack machine` runs as root and never imports code from
 * the fleet or from a unit dir.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_MANIFEST_DIR } from '../lib/paths.js'
import { BUILTIN_PLUGINS } from '../plugins/builtin.js'
import type { PluginNodeModule } from '../types.js'
import type { NodeInfo, NodeUnit } from './units.js'

export const BUILTIN_PREFIX = 'airstack/'

/** KEY=value lines (the format lib/stage.ts writes). Comments and blank lines are skipped. */
export function parseManifest(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (m) out[m[1]] = m[2]
  }
  return out
}

export function readManifest(unit: NodeUnit, dir = DEFAULT_MANIFEST_DIR): Record<string, string> | undefined {
  const f = join(dir, `${unit.project}.env`)
  return existsSync(f) ? parseManifest(readFileSync(f, 'utf-8')) : undefined
}

export interface EnabledPlugin {
  ref: string
  unit: NodeUnit
  manifest: Record<string, string>
}

/** Every (unit, plugin ref) pair on this machine, in unit order. */
export function enabledPlugins(info: NodeInfo, dir = DEFAULT_MANIFEST_DIR): EnabledPlugin[] {
  const out: EnabledPlugin[] = []
  for (const unit of info.units) {
    const manifest = readManifest(unit, dir)
    if (!manifest) continue
    for (const ref of (manifest.AIRSTACK_PLUGINS ?? '').split(/\s+/).filter(Boolean)) out.push({ ref, unit, manifest })
  }
  return out
}

/** The node part of a plugin ref: built-ins only. A bare name is a fleet plugin and has none. */
export function nodeModule(ref: string): PluginNodeModule | undefined {
  if (!ref.startsWith(BUILTIN_PREFIX)) return undefined
  return BUILTIN_PLUGINS[ref.slice(BUILTIN_PREFIX.length)]?.node
}
