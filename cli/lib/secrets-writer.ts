/**
 * secrets-writer.ts — persist a generated secret into .airstack/secrets/<machine>.jsonc,
 * keeping comments and formatting (jsonc-parser edits). File mode 600.
 * With secrets.encryption: age in airstack.yaml the value is encrypted to the recipients first:
 * writing needs no key, so a locked fleet can still save new secrets.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { applyEdits, modify } from 'jsonc-parser'
import { encryptValue, isEncrypted } from './secrets/age.js'
import { readFleetSecretsConfig } from './secrets/config.js'

export function secretsFile(fleetRoot: string, machine: string): string {
  return join(fleetRoot, '.airstack', 'secrets', `${machine}.jsonc`)
}

export async function upsertSecret(fleetRoot: string, machine: string, key: string, value: string): Promise<void> {
  const cfg = readFleetSecretsConfig(fleetRoot)
  if (cfg.encryption === 'age' && !isEncrypted(value)) {
    if (cfg.errors.length) throw new Error(`cannot encrypt ${key}: ${cfg.errors[0]}`)
    value = await encryptValue(value, cfg.recipients)
  }
  writeRaw(fleetRoot, machine, key, value)
}

/** Write a value exactly as given (already encrypted, or plaintext on purpose). */
export function writeRaw(fleetRoot: string, machine: string, key: string, value: string): void {
  const file = secretsFile(fleetRoot, machine)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '{\n}\n'
  const edits = modify(text, [key], value, { formattingOptions: { insertSpaces: true, tabSize: 2 } })
  writeFileSync(file, applyEdits(text, edits), { mode: 0o600 })
  chmodSync(file, 0o600)
}
