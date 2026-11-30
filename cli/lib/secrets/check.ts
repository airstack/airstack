/**
 * check.ts — fleet check for secrets at rest (no key needed):
 *   - the secrets: block in airstack.yaml is valid                      (fail)
 *   - no secrets: block                                                 (warn: plaintext, steer to encryption)
 *   - encryption: age, but some values are plaintext                    (warn: airstack secrets encrypt)
 *   - encryption: none, but some values are encrypted                   (warn: they cannot be used)
 *   - an age key (AGE-SECRET-KEY-1...) anywhere under .airstack/        (fail: the key must not sit next to the secrets)
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Issue } from '../fleet/types.js'
import { isEncrypted } from './age.js'
import { readFleetSecretsConfig } from './config.js'
import { readSecretsFiles } from './files.js'

export function checkSecretsAtRest(fleetRoot: string): Issue[] {
  const issues: Issue[] = []
  const cfg = readFleetSecretsConfig(fleetRoot)
  for (const e of cfg.errors) issues.push({ level: 'fail', file: 'airstack.yaml', key: 'secrets', message: e })
  const files = readSecretsFiles(fleetRoot)
  const rel = (f: string) => relative(fleetRoot, f)
  const hasValues = files.some((f) => Object.keys(f.values).length > 0)

  if (cfg.encryption === 'undeclared' && hasValues) {
    issues.push({ level: 'warn', file: 'airstack.yaml', key: 'secrets', message: 'secrets are stored in plaintext. Encrypt them at rest: airstack secrets init, then airstack secrets encrypt (or set secrets.encryption: none to opt out)' })
  }
  if (cfg.encryption === 'age') {
    for (const f of files) {
      const plain = Object.entries(f.values).filter(([, v]) => v !== '' && !isEncrypted(v)).map(([k]) => k)
      if (plain.length) issues.push({ level: 'warn', file: rel(f.file), message: `${plain.length} plaintext value(s): ${plain.join(', ')}. Encrypt them: airstack secrets encrypt` })
    }
  }
  if (cfg.encryption === 'none') {
    for (const f of files) {
      const enc = Object.entries(f.values).filter(([, v]) => isEncrypted(v)).map(([k]) => k)
      if (enc.length) issues.push({ level: 'warn', file: rel(f.file), message: `${enc.join(', ')}: encrypted, but secrets.encryption is none, so airstack cannot unlock them` })
    }
  }
  for (const f of keyFilesUnder(join(fleetRoot, '.airstack'))) {
    issues.push({ level: 'fail', file: rel(f), message: 'holds an age secret key. The key must never be in the fleet repo: move it out (see docs/SECRETS.md, "Where the key lives")' })
  }
  return issues
}

/** Files under dir (up to 1 MB each) that contain an age secret key. */
export function keyFilesUnder(dir: string): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else if (st.isFile() && st.size <= 1_000_000) {
        try { if (readFileSync(p, 'latin1').includes('AGE-SECRET-KEY-1')) out.push(p) } catch { /* unreadable: skip */ }
      }
    }
  }
  walk(dir)
  return out
}
