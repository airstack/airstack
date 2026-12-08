/**
 * get.ts — read one secret value (airstack secrets get). Never writes a file.
 *
 * A plaintext value comes back as is. An encrypted value needs the key: findKey tries the normal
 * unlock sources (unlock.ts), and only this one value is decrypted.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { decryptValue, isEncrypted } from './age.js'
import { readSecretsFiles, secretsDir } from './files.js'
import { cachedPlain, findKey } from './unlock.js'

export type GetResult = { ok: true; value: string } | { ok: false; message: string; tried: string[] }

/**
 * The value of <name> for <file>: .airstack/secrets/<file>.jsonc, then _fleet.jsonc for a machine
 * (the same lookup deploy uses: the machine file wins).
 */
export async function getSecret(fleet: { root: string; name: string }, file: string, name: string, opts: { interactive: boolean }): Promise<GetResult> {
  const files = file === '_fleet' ? ['_fleet'] : [file, '_fleet']
  const relOf = (f: string) => `.airstack/secrets/${f}.jsonc`
  const present = files.filter((f) => existsSync(join(secretsDir(fleet.root), `${f}.jsonc`)))
  if (!present.length) return { ok: false, message: `${relOf(file)} not found`, tried: [] }
  const parsed = readSecretsFiles(fleet.root)
  let rel = ''
  let v: string | undefined
  for (const fname of present) {
    const f = parsed.find((s) => s.name === fname)
    if (!f) return { ok: false, message: `${relOf(fname)} is not a valid JSONC object`, tried: [] }
    if (name in f.values) { rel = relOf(fname); v = f.values[name]; break }
  }
  if (v === undefined) return { ok: false, message: `no ${name} in ${files.map(relOf).join(' or ')}`, tried: [] }
  if (v === '') return { ok: false, message: `${name} in ${rel} is empty`, tried: [] }
  if (!isEncrypted(v)) return { ok: true, value: v }
  const cached = cachedPlain(v)
  if (cached !== undefined) return { ok: true, value: cached }
  const key = await findKey(fleet, opts)
  if (!key.identity) return { ok: false, message: 'no key found to unlock the fleet secrets', tried: key.tried }
  try {
    return { ok: true, value: await decryptValue(v, key.identity) }
  } catch {
    return { ok: false, message: `the key from ${key.source} cannot decrypt ${name} in ${rel} (a different fleet key?)`, tried: key.tried }
  }
}
