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

/** The value of <name> in .airstack/secrets/<file>.jsonc. */
export async function getSecret(fleet: { root: string; name: string }, file: string, name: string, opts: { interactive: boolean }): Promise<GetResult> {
  const rel = `.airstack/secrets/${file}.jsonc`
  if (!existsSync(join(secretsDir(fleet.root), `${file}.jsonc`))) return { ok: false, message: `${rel} not found`, tried: [] }
  const f = readSecretsFiles(fleet.root).find((s) => s.name === file)
  if (!f) return { ok: false, message: `${rel} is not a valid JSONC object`, tried: [] }
  if (!(name in f.values)) return { ok: false, message: `no ${name} in ${rel}`, tried: [] }
  const v = f.values[name]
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
