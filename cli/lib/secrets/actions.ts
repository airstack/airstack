/**
 * actions.ts — set up encryption and convert secrets files (airstack secrets, airstack init).
 *
 *   createKey        a new key pair; the key goes to one place outside the fleet repo
 *   writeSecretsBlock  secrets: { encryption: age, recipients } in airstack.yaml (text edit)
 *   encryptAll       every plaintext value -> ENC[...] (needs only the recipients)
 *   decryptAll       every ENC[...] -> plaintext (needs the fleet unlocked)
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { encryptValue, isEncrypted, newKeyPair, sealWithPassphrase } from './age.js'
import { defaultKeyFile, readFleetSecretsConfig } from './config.js'
import { readSecretsFiles } from './files.js'
import { cachedPlain } from './unlock.js'
import { writeRaw } from '../secrets-writer.js'

export type KeyStore = { kind: 'file'; path?: string } | { kind: 'keychain' } | { kind: 'passphrase'; passphrase: string; path?: string }

const inside = (root: string, p: string) => { const r = relative(resolve(root), resolve(p)); return !r.startsWith('..') && !r.startsWith('/') }

/** Make a key pair and store the key. Returns the recipient (public key) and where the key went. */
export async function createKey(fleet: { root: string; name: string }, store: KeyStore): Promise<{ recipient: string; where: string }> {
  const { identity, recipient } = await newKeyPair()
  if (store.kind === 'keychain') {
    if (process.platform !== 'darwin') throw new Error('the keychain store is macOS only')
    // `security -i` reads the command on stdin, so the key is never on a command line.
    const p = spawnSync('security', ['-i'], { input: `add-generic-password -U -s airstack -a ${fleet.name} -l "airstack ${fleet.name} secrets key" -w ${identity}\n`, encoding: 'utf-8' })
    if (p.status !== 0) throw new Error(`security add-generic-password failed: ${(p.stderr || p.stdout).trim()}`)
    return { recipient, where: `macOS Keychain (service airstack, account ${fleet.name})` }
  }
  const path = resolve(store.path ?? defaultKeyFile(fleet.name)) + (store.kind === 'passphrase' ? '.age' : '')
  if (inside(fleet.root, path)) throw new Error(`${path} is inside the fleet repo: the key must live outside it`)
  if (existsSync(path)) throw new Error(`${path} exists: airstack never overwrites a key (move it away first)`)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const data = store.kind === 'passphrase' ? await sealWithPassphrase(identity, store.passphrase) : `${identity}\n`
  writeFileSync(path, data, { mode: 0o600, flag: 'wx' })
  chmodSync(path, 0o600)
  return { recipient, where: path }
}

/** Set secrets: { encryption: age, recipients: [...] } in airstack.yaml, replacing an existing block. */
export function writeSecretsBlock(fleetRoot: string, recipients: string[], note: string): void {
  const file = join(fleetRoot, 'airstack.yaml')
  const text = readFileSync(file, 'utf8')
  const block = `secrets:\n  # Fleet secrets are encrypted at rest (docs/SECRETS.md). Public keys only: safe to commit.\n  encryption: age\n  recipients:\n${recipients.map((r) => `    - ${r}   # ${note}`).join('\n')}\n`
  const lines = text.split('\n')
  const start = lines.findIndex((l) => /^secrets:/.test(l))
  let out: string
  if (start < 0) out = `${text.replace(/\n*$/, '\n')}\n${block}`
  else {
    let end = start + 1
    while (end < lines.length && (lines[end] === '' || /^\s/.test(lines[end]))) end++
    out = [...lines.slice(0, start), ...block.trimEnd().split('\n'), ...lines.slice(end)].join('\n')
  }
  writeFileSync(file, out)
}

/** Encrypt every plaintext value in every secrets file. Comments and order stay. */
export async function encryptAll(fleetRoot: string): Promise<{ count: number; files: string[] }> {
  const cfg = readFleetSecretsConfig(fleetRoot)
  if (cfg.encryption !== 'age') throw new Error('secrets.encryption is not age in airstack.yaml (airstack secrets init)')
  if (cfg.errors.length) throw new Error(cfg.errors[0])
  let count = 0
  const files: string[] = []
  for (const f of readSecretsFiles(fleetRoot)) {
    let n = 0
    for (const [k, v] of Object.entries(f.values)) {
      if (v === '' || isEncrypted(v)) continue
      writeRaw(fleetRoot, f.name, k, await encryptValue(v, cfg.recipients))
      n++
    }
    if (n) { count += n; files.push(`${f.name}.jsonc (${n})`) }
  }
  return { count, files }
}

/** Write every encrypted value back as plaintext. The fleet must be unlocked in this run. */
export function decryptAll(fleetRoot: string): { count: number } {
  let count = 0
  for (const f of readSecretsFiles(fleetRoot)) {
    for (const [k, v] of Object.entries(f.values)) {
      if (!isEncrypted(v)) continue
      const p = cachedPlain(v)
      if (p === undefined) throw new Error(`${k} in ${f.name}.jsonc is not unlocked`)
      writeRaw(fleetRoot, f.name, k, p)
      count++
    }
  }
  return { count }
}

/** Re-encrypt every encrypted value to the current recipients, in memory (no plaintext on disk). */
export async function rekeyAll(fleetRoot: string): Promise<{ count: number }> {
  const cfg = readFleetSecretsConfig(fleetRoot)
  if (cfg.encryption !== 'age') throw new Error('secrets.encryption is not age in airstack.yaml')
  if (cfg.errors.length) throw new Error(cfg.errors[0])
  let count = 0
  for (const f of readSecretsFiles(fleetRoot)) {
    for (const [k, v] of Object.entries(f.values)) {
      if (!isEncrypted(v)) continue
      const p = cachedPlain(v)
      if (p === undefined) throw new Error(`${k} in ${f.name}.jsonc is not unlocked`)
      writeRaw(fleetRoot, f.name, k, await encryptValue(p, cfg.recipients))
      count++
    }
  }
  return { count }
}
