/**
 * age.ts — encrypt and decrypt single secret values (age format, typage library, no binary).
 *
 * An encrypted value in a secrets file is one string: ENC[age:<base64 of the age file>].
 * The age file is standard: `age -d` opens it (base64-decode first).
 * Encrypting needs only the public recipients, never the key.
 */

import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption'

const ENC_RE = /^ENC\[age:([A-Za-z0-9+/]+={0,2})\]$/
const LOCKED_RE = /^\[locked:[A-Za-z0-9_]+\]$/

export const isEncrypted = (v: string): boolean => ENC_RE.test(v)

/** Stand-in for an encrypted value while the fleet is locked. Never valid config. */
export const lockedValue = (name: string): string => `[locked:${name}]`
export const isLockedValue = (v: string): boolean => LOCKED_RE.test(v)

export const isIdentity = (s: string): boolean => /^AGE-SECRET-KEY-1[0-9A-Z]+$/.test(s.trim())
export const isRecipient = (s: string): boolean => /^age1[0-9a-z]{20,}$/.test(s.trim())

export async function encryptValue(plain: string, recipients: string[]): Promise<string> {
  if (!recipients.length) throw new Error('no recipients (secrets.recipients in airstack.yaml)')
  const e = new Encrypter()
  for (const r of recipients) e.addRecipient(r)
  const ct = await e.encrypt(plain)
  return `ENC[age:${Buffer.from(ct).toString('base64')}]`
}

export async function decryptValue(enc: string, identity: string): Promise<string> {
  const m = ENC_RE.exec(enc)
  if (!m) throw new Error('not an encrypted value')
  const d = new Decrypter()
  d.addIdentity(identity.trim())
  return d.decrypt(new Uint8Array(Buffer.from(m[1], 'base64')), 'text')
}

/** A new X25519 key pair (works with every age version). */
export async function newKeyPair(): Promise<{ identity: string; recipient: string }> {
  const identity = await generateX25519Identity()
  return { identity, recipient: await identityToRecipient(identity) }
}

export async function recipientOf(identity: string): Promise<string> {
  return identityToRecipient(identity.trim())
}

/** The identity, encrypted with a passphrase (scrypt): for the `prompt` unlock source. */
export async function sealWithPassphrase(identity: string, passphrase: string): Promise<Uint8Array> {
  const e = new Encrypter()
  e.setPassphrase(passphrase)
  return e.encrypt(identity)
}

export async function openWithPassphrase(sealed: Uint8Array, passphrase: string): Promise<string> {
  const d = new Decrypter()
  d.addPassphrase(passphrase)
  return (await d.decrypt(sealed, 'text')).trim()
}
