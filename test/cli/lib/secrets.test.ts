// Secrets at rest: age values, unlock sources, writer, fleet check, init/encrypt/decrypt.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmpDir } from '../helpers'
import { decryptValue, encryptValue, isEncrypted, isLockedValue, newKeyPair, openWithPassphrase, sealWithPassphrase } from '../../../cli/lib/secrets/age'
import { readFleetSecretsConfig, readUnlockConfig } from '../../../cli/lib/secrets/config'
import { clearUnlockCache, encryptedCount, findKey, unlockFleet } from '../../../cli/lib/secrets/unlock'
import { createKey, decryptAll, encryptAll, rekeyAll, writeSecretsBlock } from '../../../cli/lib/secrets/actions'
import { checkSecretsAtRest } from '../../../cli/lib/secrets/check'
import { upsertSecret, writeRaw } from '../../../cli/lib/secrets-writer'
import { loadSecrets } from '../../../cli/lib/fleet/secrets'

let root = ''
let cfgDir = ''
const fleet = () => ({ root, name: 'acme' })
const secrets = (name: string) => readFileSync(join(root, '.airstack/secrets', `${name}.jsonc`), 'utf8')
const ayaml = (extra = '') => writeFileSync(join(root, 'airstack.yaml'), `fleet:\n  name: acme\n${extra}`)

beforeEach(() => {
  root = makeTmpDir('secrets')
  cfgDir = makeTmpDir('secrets-cfg')
  process.env.AIRSTACK_CONFIG_DIR = cfgDir
  delete process.env.AIRSTACK_SECRETS_KEY
  mkdirSync(join(root, '.airstack/secrets'), { recursive: true })
  clearUnlockCache()
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(cfgDir, { recursive: true, force: true })
  delete process.env.AIRSTACK_SECRETS_KEY
})

describe('age values', () => {
  it('round trip; a different key cannot decrypt', async () => {
    const a = await newKeyPair(); const b = await newKeyPair()
    const enc = await encryptValue('s3cret value', [a.recipient])
    expect(isEncrypted(enc)).toBe(true)
    expect(enc).not.toContain('s3cret')
    expect(await decryptValue(enc, a.identity)).toBe('s3cret value')
    await expect(decryptValue(enc, b.identity)).rejects.toThrow()
  })
  it('two recipients: either key decrypts', async () => {
    const a = await newKeyPair(); const b = await newKeyPair()
    const enc = await encryptValue('x', [a.recipient, b.recipient])
    expect(await decryptValue(enc, b.identity)).toBe('x')
  })
  it('passphrase-sealed key', async () => {
    const a = await newKeyPair()
    const sealed = await sealWithPassphrase(a.identity, 'correct horse')
    expect(await openWithPassphrase(sealed, 'correct horse')).toBe(a.identity)
    await expect(openWithPassphrase(sealed, 'wrong')).rejects.toThrow()
  })
})

describe('config', () => {
  it('airstack.yaml: missing, none, age, bad', async () => {
    ayaml(); expect(readFleetSecretsConfig(root).encryption).toBe('undeclared')
    ayaml('secrets:\n  encryption: none\n'); expect(readFleetSecretsConfig(root).encryption).toBe('none')
    const { recipient } = await newKeyPair()
    ayaml(`secrets:\n  encryption: age\n  recipients: [${recipient}]\n`)
    expect(readFleetSecretsConfig(root)).toMatchObject({ encryption: 'age', recipients: [recipient], errors: [] })
    ayaml('secrets:\n  encryption: age\n  recipients: [nope]\n')
    expect(readFleetSecretsConfig(root).errors[0]).toMatch(/not an age public key/)
  })
  it('unlock settings per fleet; unknown sources are noted', () => {
    expect(readUnlockConfig('acme').cfg.order).toEqual(['env', 'keyCommand', 'keychain', 'keyFile', 'prompt'])
    expect(readUnlockConfig('acme').cfg.keyFile).toBe(join(cfgDir, 'keys', 'acme.key'))
    writeFileSync(join(cfgDir, 'config.yaml'), 'fleets:\n  acme:\n    unlock: [keyCommand, bogus]\n    keyCommand: echo hi\n')
    const r = readUnlockConfig('acme')
    expect(r.cfg).toMatchObject({ order: ['keyCommand'], keyCommand: 'echo hi' })
    expect(r.notes[0]).toMatch(/unknown unlock source 'bogus'/)
  })
})

async function setupEncrypted(values: Record<string, string>) {
  const kp = await newKeyPair()
  ayaml(`secrets:\n  encryption: age\n  recipients: [${kp.recipient}]\n`)
  for (const [k, v] of Object.entries(values)) await upsertSecret(root, 'web-1', k, v)
  return kp
}

describe('writer and loader', () => {
  it('upsertSecret encrypts with encryption: age (no key needed), keeps plaintext without it', async () => {
    await setupEncrypted({ TOKEN: 'tok-123456789' })
    expect(secrets('web-1')).not.toContain('tok-123456789')
    expect(secrets('web-1')).toMatch(/"TOKEN": "ENC\[age:/)
    expect((statSync(join(root, '.airstack/secrets/web-1.jsonc')).mode & 0o777)).toBe(0o600)
    ayaml()
    await upsertSecret(root, 'plain', 'A', 'visible')
    expect(secrets('plain')).toContain('"A": "visible"')
  })
  it('locked: loadSecrets gives a stand-in; unlocked: the value', async () => {
    const kp = await setupEncrypted({ TOKEN: 'tok-123456789' })
    expect(loadSecrets(root, 'web-1', []).TOKEN).toBe('[locked:TOKEN]')
    expect(isLockedValue('[locked:TOKEN]')).toBe(true)
    process.env.AIRSTACK_SECRETS_KEY = kp.identity
    expect(await unlockFleet(fleet(), { interactive: false })).toMatchObject({ ok: true, source: 'env', decrypted: 1 })
    expect(loadSecrets(root, 'web-1', []).TOKEN).toBe('tok-123456789')
  })
})

describe('unlock sources', () => {
  it('nothing encrypted: ok without a key', async () => {
    ayaml(); writeRaw(root, 'web-1', 'A', 'plain')
    expect(encryptedCount(root)).toBe(0)
    expect((await unlockFleet(fleet(), { interactive: false })).ok).toBe(true)
  })
  it('no source: fails and lists what it tried', async () => {
    await setupEncrypted({ T: 'v' })
    const r = await unlockFleet(fleet(), { interactive: false })
    expect(r.ok).toBe(false)
    expect(r.tried.join('\n')).toMatch(/AIRSTACK_SECRETS_KEY not set[\s\S]*keyFile: .* not found[\s\S]*prompt: .* not found/)
  })
  it('keyCommand prints the key', async () => {
    const kp = await setupEncrypted({ T: 'v' })
    const f = join(cfgDir, 'k'); writeFileSync(f, kp.identity); chmodSync(f, 0o600)
    writeFileSync(join(cfgDir, 'config.yaml'), `fleets:\n  acme:\n    unlock: [keyCommand]\n    keyCommand: cat ${f}\n`)
    expect(await unlockFleet(fleet(), { interactive: false })).toMatchObject({ ok: true, source: 'keyCommand' })
  })
  it('keyFile: must be mode 600 and outside the fleet repo', async () => {
    const kp = await setupEncrypted({ T: 'v' })
    const f = join(cfgDir, 'keys', 'acme.key'); mkdirSync(join(cfgDir, 'keys')); writeFileSync(f, kp.identity); chmodSync(f, 0o644)
    expect((await findKey(fleet(), { interactive: false })).tried.join()).toMatch(/must be mode 600/)
    chmodSync(f, 0o600)
    expect((await findKey(fleet(), { interactive: false })).source).toBe('keyFile')
    const inRepo = join(root, '.airstack', 'my.key'); writeFileSync(inRepo, kp.identity); chmodSync(inRepo, 0o600)
    writeFileSync(join(cfgDir, 'config.yaml'), `fleets:\n  acme:\n    keyFile: ${inRepo}\n`)
    expect((await findKey(fleet(), { interactive: false })).tried.join()).toMatch(/inside the fleet repo/)
  })
  it('a key of another fleet: a clear message', async () => {
    await setupEncrypted({ T: 'v' })
    process.env.AIRSTACK_SECRETS_KEY = (await newKeyPair()).identity
    const r = await unlockFleet(fleet(), { interactive: false })
    expect(r).toMatchObject({ ok: false, source: 'env' })
    expect(r.message).toMatch(/cannot decrypt T in web-1.jsonc/)
  })
})

describe('init, encrypt, decrypt', () => {
  it('createKey: key file 600 outside the repo, never overwritten', async () => {
    ayaml()
    const k = await createKey(fleet(), { kind: 'file' })
    expect(k.where).toBe(join(cfgDir, 'keys', 'acme.key'))
    expect(statSync(k.where).mode & 0o777).toBe(0o600)
    expect(readFileSync(k.where, 'utf8')).toMatch(/^AGE-SECRET-KEY-1/)
    await expect(createKey(fleet(), { kind: 'file' })).rejects.toThrow(/never overwrites/)
    await expect(createKey(fleet(), { kind: 'file', path: join(root, 'k.key') })).rejects.toThrow(/inside the fleet repo/)
  })
  it('writeSecretsBlock appends, then replaces encryption: none', async () => {
    ayaml('# keep me\n')
    writeSecretsBlock(root, ['age1aaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], 'n')
    expect(readFileSync(join(root, 'airstack.yaml'), 'utf8')).toMatch(/# keep me\n\nsecrets:\n[\s\S]*encryption: age\n  recipients:\n    - age1a+ {3}# n\n$/)
    ayaml('secrets:\n  encryption: none\nother: 1\n')
    writeSecretsBlock(root, ['age1bbbbbbbbbbbbbbbbbbbbbbbbbbbbb'], 'n')
    const t = readFileSync(join(root, 'airstack.yaml'), 'utf8')
    expect(t).not.toContain('encryption: none')
    expect(t).toContain('other: 1')
  })
  it('encryptAll keeps comments; decryptAll restores plaintext', async () => {
    ayaml()
    writeFileSync(join(root, '.airstack/secrets/web-1.jsonc'), '{\n  // a comment\n  "A": "alpha-value",\n  "B": ""\n}\n')
    const k = await createKey(fleet(), { kind: 'file' })
    writeSecretsBlock(root, [k.recipient], 'n')
    expect((await encryptAll(root)).count).toBe(1)
    expect(secrets('web-1')).toContain('// a comment')
    expect(secrets('web-1')).not.toContain('alpha-value')
    expect((await encryptAll(root)).count).toBe(0)
    expect((await unlockFleet(fleet(), { interactive: false })).source).toBe('keyFile')
    expect(decryptAll(root).count).toBe(1)
    expect(secrets('web-1')).toContain('"A": "alpha-value"')
  })
})

describe('rekey', () => {
  it('a second recipient can decrypt after rekey; the first key still can', async () => {
    const a = await setupEncrypted({ T: 'value-1' })
    const b = await newKeyPair()
    ayaml(`secrets:\n  encryption: age\n  recipients: [${a.recipient}, ${b.recipient}]\n`)
    process.env.AIRSTACK_SECRETS_KEY = a.identity
    await unlockFleet(fleet(), { interactive: false })
    expect((await rekeyAll(root)).count).toBe(1)
    const enc = /"T": "(ENC\[age:[^"]+\])"/.exec(secrets('web-1'))![1]
    expect(await decryptValue(enc, b.identity)).toBe('value-1')
    expect(await decryptValue(enc, a.identity)).toBe('value-1')
  })
})

describe('fleet check (at rest)', () => {
  const msgs = () => checkSecretsAtRest(root).map((i) => `${i.level} ${i.message}`)
  it('plaintext without a secrets block: warn; encryption none: quiet', () => {
    ayaml(); writeRaw(root, 'web-1', 'A', 'x')
    expect(msgs()[0]).toMatch(/^warn secrets are stored in plaintext/)
    ayaml('secrets:\n  encryption: none\n')
    expect(msgs()).toEqual([])
  })
  it('age with a plaintext value: warn naming it', async () => {
    await setupEncrypted({ T: 'v' }); writeRaw(root, 'web-1', 'PLAIN', 'x')
    expect(msgs()).toEqual(['warn 1 plaintext value(s): PLAIN. Encrypt them: airstack secrets encrypt'])
  })
  it('a key anywhere under .airstack/: fail', async () => {
    ayaml('secrets:\n  encryption: none\n')
    writeFileSync(join(root, '.airstack', '.unlockkey.env'), `KEY=${(await newKeyPair()).identity}\n`)
    expect(msgs()[0]).toMatch(/^fail holds an age secret key/)
    expect(existsSync(join(root, '.airstack', '.unlockkey.env'))).toBe(true)
  })
})
