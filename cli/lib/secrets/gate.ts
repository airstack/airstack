// gate.ts — commands that use real secret values (connect to machines, deploy) unlock first.
// Offline commands (fleet check, list, show, config, images --offline) never ask for the key.

import { resolve } from 'node:path'
import { loadFleet } from '../fleet.js'
import type { Output } from '../output.js'
import { encryptedCount, unlockFleet } from './unlock.js'

export async function ensureUnlocked(fleetPath: string, out: Output): Promise<boolean> {
  const root = resolve(fleetPath)
  if (encryptedCount(root) === 0) return true
  const fleet = loadFleet(root)
  const r = await unlockFleet({ root, name: fleet.name }, { interactive: true })
  if (r.ok) return true
  out.fail(`the fleet secrets are locked: ${r.message}`)
  for (const t of r.tried) out.info(`  ${t}`)
  out.next('airstack secrets status   (shows the unlock sources; docs/SECRETS.md)')
  return false
}
