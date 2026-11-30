/**
 * unlock.ts — get this user's key for a fleet and decrypt its secrets into memory, once per run.
 *
 * Sources, tried in the order from readUnlockConfig (default env, keyCommand, keychain, keyFile,
 * prompt); the first that gives a key wins:
 *   env         AIRSTACK_SECRETS_KEY
 *   keyCommand  a command that prints the key (e.g. a password manager CLI; it may ask for Touch ID)
 *   keychain    macOS Keychain, service "airstack", account <fleet>
 *   keyFile     a key file outside the fleet repo, mode 600
 *   prompt      a passphrase (TTY only) for the sealed key file <keyFile>.age
 *
 * A key inside the fleet repo is refused: the key must not sit next to what it protects.
 * The decrypted values live only in this process (cache below); nothing is written.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { decryptValue, isEncrypted, isIdentity, openWithPassphrase } from './age.js'
import { readUnlockConfig, type UnlockSource } from './config.js'
import { readSecretsFiles } from './files.js'

const plain = new Map<string, string>()

/** The decrypted value of an ENC[...] string, when this run has unlocked it. */
export function cachedPlain(enc: string): string | undefined {
  return plain.get(enc)
}

/** Test hook. */
export function clearUnlockCache(): void { plain.clear() }

export function encryptedCount(fleetRoot: string): number {
  return readSecretsFiles(fleetRoot).reduce((n, f) => n + Object.values(f.values).filter(isEncrypted).length, 0)
}

const inside = (root: string, p: string) => { const r = relative(resolve(root), resolve(p)); return !r.startsWith('..') && !r.startsWith('/') }

export interface KeyResult { identity?: string; source?: UnlockSource; tried: string[] }

export async function findKey(fleet: { root: string; name: string }, opts: { interactive: boolean }): Promise<KeyResult> {
  const { cfg, notes } = readUnlockConfig(fleet.name)
  const tried = [...notes]
  const ok = (identity: string, source: UnlockSource): KeyResult | undefined => {
    if (isIdentity(identity)) return { identity: identity.trim(), source, tried }
    tried.push(`${source}: the value is not an age key (AGE-SECRET-KEY-1...)`)
    return undefined
  }
  for (const source of cfg.order) {
    let r: KeyResult | undefined
    switch (source) {
      case 'env': {
        const v = process.env.AIRSTACK_SECRETS_KEY
        if (v) r = ok(v, source); else tried.push('env: AIRSTACK_SECRETS_KEY not set')
        break
      }
      case 'keyCommand': {
        if (!cfg.keyCommand) { tried.push('keyCommand: not set'); break }
        const p = spawnSync('sh', ['-c', cfg.keyCommand], { encoding: 'utf-8', stdio: ['inherit', 'pipe', 'inherit'] })
        if (p.status === 0) r = ok(p.stdout, source); else tried.push(`keyCommand: exit ${p.status}`)
        break
      }
      case 'keychain': {
        if (process.platform !== 'darwin') { tried.push('keychain: macOS only'); break }
        const p = spawnSync('security', ['find-generic-password', '-s', 'airstack', '-a', fleet.name, '-w'], { encoding: 'utf-8' })
        if (p.status === 0) r = ok(p.stdout, source); else tried.push(`keychain: no item (service airstack, account ${fleet.name})`)
        break
      }
      case 'keyFile': {
        if (!existsSync(cfg.keyFile)) { tried.push(`keyFile: ${cfg.keyFile} not found`); break }
        if (inside(fleet.root, cfg.keyFile)) { tried.push(`keyFile: refused, ${cfg.keyFile} is inside the fleet repo (move it out)`); break }
        if ((statSync(cfg.keyFile).mode & 0o077) !== 0) { tried.push(`keyFile: refused, ${cfg.keyFile} must be mode 600 (chmod 600 it)`); break }
        r = ok(readFileSync(cfg.keyFile, 'utf8'), source)
        break
      }
      case 'prompt': {
        if (!existsSync(cfg.sealedFile)) { tried.push(`prompt: ${cfg.sealedFile} not found`); break }
        if (!opts.interactive || !process.stdin.isTTY) { tried.push('prompt: no terminal'); break }
        const pass = readHidden(`Passphrase for the ${fleet.name} secrets key: `)
        try { r = ok(await openWithPassphrase(new Uint8Array(readFileSync(cfg.sealedFile)), pass), source) } catch { tried.push('prompt: wrong passphrase') }
        break
      }
    }
    if (r) return r
  }
  return { tried }
}

/** Read a line from the terminal without echo. */
export function readHidden(prompt: string): string {
  process.stderr.write(prompt)
  const p = spawnSync('sh', ['-c', 'stty -echo < /dev/tty; IFS= read -r v < /dev/tty; stty echo < /dev/tty; printf "%s" "$v"'], { encoding: 'utf-8', stdio: ['inherit', 'pipe', 'inherit'] })
  process.stderr.write('\n')
  return p.stdout ?? ''
}

export interface UnlockResult { ok: boolean; source?: UnlockSource; decrypted: number; message?: string; tried: string[] }

/** Decrypt every encrypted value of the fleet into memory. Nothing to decrypt = ok. */
export async function unlockFleet(fleet: { root: string; name: string }, opts: { interactive: boolean }): Promise<UnlockResult> {
  const files = readSecretsFiles(fleet.root)
  const todo = files.flatMap((f) => Object.entries(f.values).filter(([, v]) => isEncrypted(v) && !plain.has(v)).map(([k, v]) => ({ f, k, v })))
  if (todo.length === 0) return { ok: true, decrypted: 0, tried: [] }
  const key = await findKey(fleet, opts)
  if (!key.identity) return { ok: false, decrypted: 0, tried: key.tried, message: 'no key found to unlock the fleet secrets' }
  for (const t of todo) {
    try { plain.set(t.v, await decryptValue(t.v, key.identity)) } catch {
      return { ok: false, decrypted: 0, source: key.source, tried: key.tried, message: `the key from ${key.source} cannot decrypt ${t.k} in ${t.f.name}.jsonc (a different fleet key?)` }
    }
  }
  return { ok: true, source: key.source, decrypted: todo.length, tried: key.tried }
}
