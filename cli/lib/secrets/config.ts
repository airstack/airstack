/**
 * config.ts — where encryption is set (airstack.yaml, committed) and how this user unlocks
 * (~/.config/airstack/config.yaml, per user, never in the fleet repo).
 *
 * airstack.yaml:
 *   secrets:
 *     encryption: age            # age | none (none = plaintext on purpose; missing = warn)
 *     recipients: [age1...]      # public keys; every value is encrypted to all of them
 *
 * ~/.config/airstack/config.yaml (AIRSTACK_CONFIG_DIR overrides the folder):
 *   fleets:
 *     <fleet name>:
 *       unlock: [env, keyCommand, keychain, keyFile, prompt]   # order (this is the default)
 *       keyCommand: op document get airstack-<fleet>        # prints the key
 *       keyFile: ~/.config/airstack/keys/<fleet>.key         # default path
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import yaml from 'js-yaml'
import { isRecipient } from './age.js'

export type Encryption = 'undeclared' | 'none' | 'age'

export interface FleetSecretsConfig {
  encryption: Encryption
  recipients: string[]
  /** Problems in the secrets: block (fail level). */
  errors: string[]
}

export function readFleetSecretsConfig(fleetRoot: string): FleetSecretsConfig {
  const file = join(fleetRoot, 'airstack.yaml')
  const cfg: FleetSecretsConfig = { encryption: 'undeclared', recipients: [], errors: [] }
  if (!existsSync(file)) return cfg
  let raw: unknown
  try { raw = yaml.load(readFileSync(file, 'utf8')) } catch { return cfg }
  const s = (raw as { secrets?: unknown } | null)?.secrets
  if (s === undefined || s === null) return cfg
  if (typeof s !== 'object') { cfg.errors.push('secrets must be a mapping (encryption: age | none)'); return cfg }
  const { encryption, recipients } = s as { encryption?: unknown; recipients?: unknown }
  if (encryption === 'none') { cfg.encryption = 'none'; return cfg }
  if (encryption !== 'age') { cfg.errors.push('secrets.encryption must be age or none'); return cfg }
  cfg.encryption = 'age'
  if (!Array.isArray(recipients) || recipients.length === 0) cfg.errors.push('secrets.recipients: list at least one age public key (age1...)')
  else for (const r of recipients) {
    if (typeof r === 'string' && isRecipient(r)) cfg.recipients.push(r.trim())
    else cfg.errors.push(`secrets.recipients: '${String(r)}' is not an age public key (age1...)`)
  }
  return cfg
}

export const UNLOCK_SOURCES = ['env', 'keyCommand', 'keychain', 'keyFile', 'prompt'] as const
export type UnlockSource = (typeof UNLOCK_SOURCES)[number]

export interface UnlockConfig {
  order: UnlockSource[]
  keyCommand?: string
  keyFile: string
  /** The passphrase-sealed key file (prompt source): keyFile + '.age'. */
  sealedFile: string
}

export function configDir(): string {
  return resolve(process.env.AIRSTACK_CONFIG_DIR || join(homedir(), '.config', 'airstack'))
}

const expandHome = (p: string) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)

export function defaultKeyFile(fleet: string): string {
  return join(configDir(), 'keys', `${fleet}.key`)
}

/** This user's unlock settings for one fleet. Unknown sources are dropped (with a note). */
export function readUnlockConfig(fleet: string): { cfg: UnlockConfig; notes: string[] } {
  const notes: string[] = []
  let entry: Record<string, unknown> = {}
  const file = join(configDir(), 'config.yaml')
  if (existsSync(file)) {
    try {
      const raw = yaml.load(readFileSync(file, 'utf8')) as { fleets?: Record<string, Record<string, unknown>> } | null
      entry = raw?.fleets?.[fleet] ?? {}
    } catch (e) {
      notes.push(`${file}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
    }
  }
  let order: UnlockSource[] = [...UNLOCK_SOURCES]
  if (Array.isArray(entry.unlock)) {
    order = []
    for (const s of entry.unlock) {
      if ((UNLOCK_SOURCES as readonly string[]).includes(String(s))) order.push(s as UnlockSource)
      else notes.push(`unknown unlock source '${String(s)}' (use ${UNLOCK_SOURCES.join(', ')})`)
    }
  }
  const keyFile = typeof entry.keyFile === 'string' ? resolve(expandHome(entry.keyFile)) : defaultKeyFile(fleet)
  return {
    cfg: { order, keyCommand: typeof entry.keyCommand === 'string' ? entry.keyCommand : undefined, keyFile, sealedFile: `${keyFile}.age` },
    notes,
  }
}
