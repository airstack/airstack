// files.ts — the fleet's secrets files (.airstack/secrets/*.jsonc), read raw (values as written).

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import { isPlainObject } from '../merge.js'

export const secretsDir = (fleetRoot: string) => join(fleetRoot, '.airstack', 'secrets')

export interface SecretsFile { file: string; name: string; values: Record<string, string> }

/** Every secrets file with its raw string values (parse errors: the file is skipped; loadSecrets reports them). */
export function readSecretsFiles(fleetRoot: string): SecretsFile[] {
  const dir = secretsDir(fleetRoot)
  if (!existsSync(dir)) return []
  const out: SecretsFile[] = []
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.jsonc')).sort()) {
    const file = join(dir, f)
    const data = parseJsonc(readFileSync(file, 'utf8'), [], { allowTrailingComma: true })
    if (!isPlainObject(data)) continue
    const values: Record<string, string> = {}
    for (const [k, v] of Object.entries(data)) if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') values[k] = String(v)
    out.push({ file, name: f.replace(/\.jsonc$/, ''), values })
  }
  return out
}
