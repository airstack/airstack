/**
 * airstack secrets — fleet secrets at rest (age). Only `get` prints a secret value. docs/SECRETS.md.
 *
 *   status [--test]                     encryption, recipients, plaintext/encrypted counts, unlock sources
 *                                       (--test: really unlock, e.g. run keyCommand)
 *   init [--keychain | --key-file <path> | --passphrase]
 *                                       new key pair: the key to one place outside the repo, the
 *                                       public key into airstack.yaml
 *   encrypt                             encrypt every plaintext value (needs no key)
 *   rekey                               re-encrypt every value to the current recipients (needs the key)
 *   decrypt --yes                       write every value back as plaintext (needs the key)
 *   set <machine|_fleet> <NAME>         store a value read from stdin (a prompt on a terminal)
 *   get <machine|_fleet> <NAME> [--copy]  print one value (the only command that prints one;
 *                                       --copy: to the clipboard instead). secrets-get.ts
 */

import { readFileSync } from 'node:fs'
import { loadFleet } from '../lib/fleet.js'
import { createKey, decryptAll, encryptAll, rekeyAll, writeSecretsBlock, type KeyStore } from '../lib/secrets/actions.js'
import { isEncrypted } from '../lib/secrets/age.js'
import { readFleetSecretsConfig, readUnlockConfig } from '../lib/secrets/config.js'
import { readSecretsFiles } from '../lib/secrets/files.js'
import { readHidden, unlockFleet } from '../lib/secrets/unlock.js'
import { upsertSecret } from '../lib/secrets-writer.js'
import { EXIT, type Output } from '../lib/output.js'

export const SECRETS_USAGE = `Usage: airstack secrets <command>

  status [--test]                    encryption, counts, unlock sources (--test: really unlock)
  init [--keychain | --key-file <path> | --passphrase]
                                     new key pair: key outside the repo, public key in airstack.yaml
  encrypt                            encrypt every plaintext value (no key needed)
  rekey                              re-encrypt every value for the current recipients (needs the key)
  decrypt --yes                      write every value back as plaintext (needs the key)
  set <machine|_fleet> <NAME>        store a value from stdin (a hidden prompt on a terminal)
  get <machine|_fleet> <NAME> [--copy]
                                     print one value (needs the key if it is encrypted);
                                     --copy: to the clipboard (macOS pbcopy), nothing on stdout

Secrets are protected at rest only. docs/SECRETS.md says what that does and does not cover.`

export async function secretsCommand(args: string[], fleetPath: string, out: Output): Promise<number> {
  const [sub, ...rest] = args
  const fleet = loadFleet(fleetPath)
  const f = { root: fleet.root, name: fleet.name }
  switch (sub) {
    case 'status': return status(f, rest.includes('--test'), out)
    case 'init': return init(f, rest, out)
    case 'encrypt': {
      try {
        const r = await encryptAll(fleet.root)
        if (r.count === 0) out.ok('nothing to encrypt: every value is encrypted')
        else out.ok(`encrypted ${r.count} value(s): ${r.files.join(', ')}`)
        return EXIT.OK
      } catch (e) {
        out.fail(e instanceof Error ? e.message : String(e))
        return EXIT.FAIL
      }
    }
    case 'rekey': {
      const u = await unlockFleet(f, { interactive: true })
      if (!u.ok) { out.fail(u.message ?? 'cannot unlock'); for (const t of u.tried) out.info(`  ${t}`); return EXIT.FAIL }
      try {
        const r = await rekeyAll(fleet.root)
        out.ok(`re-encrypted ${r.count} value(s) for ${readFleetSecretsConfig(fleet.root).recipients.length} recipient(s)`)
        return EXIT.OK
      } catch (e) {
        out.fail(e instanceof Error ? e.message : String(e))
        return EXIT.FAIL
      }
    }
    case 'decrypt': {
      if (!rest.includes('--yes')) {
        out.fail('decrypt writes every secret back as plaintext. Run it again with --yes if you mean it')
        return EXIT.USAGE
      }
      const u = await unlockFleet(f, { interactive: true })
      if (!u.ok) { out.fail(u.message ?? 'cannot unlock'); for (const t of u.tried) out.info(`  ${t}`); return EXIT.FAIL }
      const r = decryptAll(fleet.root)
      out.ok(`decrypted ${r.count} value(s); they are plaintext again`)
      out.next('airstack secrets encrypt   (to protect them again)')
      return EXIT.OK
    }
    case 'set': {
      const [file, name] = rest.filter((a) => !a.startsWith('-'))
      if (!file || !name || !/^[A-Z][A-Z0-9_]*$/.test(name) || !/^[a-z0-9_][a-z0-9_-]*$/.test(file)) {
        out.fail('usage: airstack secrets set <machine|_fleet> <NAME>   (NAME: capital letters, digits, _)')
        return EXIT.USAGE
      }
      if (file !== '_fleet' && !fleet.machines.some((m) => m.name === file)) {
        out.fail(`no machine '${file}' (use _fleet for fleet-wide secrets)`)
        return EXIT.USAGE
      }
      const value = process.stdin.isTTY ? readHidden(`${name}: `) : readFileSync(0, 'utf8').replace(/\r?\n$/, '')
      if (!value) { out.fail('empty value: nothing stored'); return EXIT.USAGE }
      await upsertSecret(fleet.root, file, name, value)
      const enc = readFleetSecretsConfig(fleet.root).encryption === 'age'
      out.ok(`stored ${name} in .airstack/secrets/${file}.jsonc${enc ? ' (encrypted)' : ' (plaintext: encryption is not on)'}`)
      return EXIT.OK
    }
    case 'get': {
      const { secretsGet } = await import('./secrets-get.js')
      return secretsGet({ ...f, machines: fleet.machines }, rest)
    }
    case undefined: case '--help': case '-h':
      out.info(SECRETS_USAGE)
      return sub ? EXIT.OK : EXIT.USAGE
    default:
      out.fail(`unknown secrets command: ${sub}`)
      out.next('airstack secrets --help')
      return EXIT.USAGE
  }
}

async function status(f: { root: string; name: string }, test: boolean, out: Output): Promise<number> {
  const cfg = readFleetSecretsConfig(f.root)
  for (const e of cfg.errors) out.fail(`airstack.yaml secrets: ${e}`)
  out.info(`encryption  ${cfg.encryption === 'age' ? `age, ${cfg.recipients.length} recipient(s)` : cfg.encryption === 'none' ? 'none (plaintext on purpose)' : 'not set (plaintext)'}`)
  for (const r of cfg.recipients) out.info(`  recipient ${r.slice(0, 12)}…${r.slice(-6)}`)
  for (const file of readSecretsFiles(f.root)) {
    const vals = Object.values(file.values)
    const enc = vals.filter(isEncrypted).length
    const plain = vals.filter((v) => v !== '' && !isEncrypted(v)).length
    const line = `${file.name}.jsonc: ${enc} encrypted, ${plain} plaintext`
    if (cfg.encryption === 'age' && plain) out.warn(line); else out.info(line)
  }
  const { cfg: u, notes } = readUnlockConfig(f.name)
  for (const n of notes) out.warn(n)
  out.info(`unlock order: ${u.order.join(', ')}`)
  out.info(`  keyCommand: ${u.keyCommand ?? '(not set)'}`)
  out.info(`  keyFile:    ${u.keyFile}`)
  if (!test) {
    out.next('airstack secrets status --test   (really unlock: may ask for Touch ID or a passphrase)')
    return out.code()
  }
  const r = await unlockFleet(f, { interactive: true })
  if (r.ok) out.ok(r.decrypted ? `unlocked with ${r.source}: ${r.decrypted} value(s) decrypt` : 'nothing encrypted yet')
  else { out.fail(r.message ?? 'cannot unlock'); for (const t of r.tried) out.info(`  ${t}`) }
  return r.ok ? out.code() : EXIT.FAIL
}

async function init(f: { root: string; name: string }, args: string[], out: Output): Promise<number> {
  const cfg = readFleetSecretsConfig(f.root)
  if (cfg.encryption === 'age') {
    out.fail('encryption is already set up (secrets.encryption: age). To add a key, add its public key to secrets.recipients, then airstack secrets encrypt')
    return EXIT.USAGE
  }
  let store: KeyStore = { kind: 'file' }
  const kf = args.indexOf('--key-file')
  if (args.includes('--keychain')) store = { kind: 'keychain' }
  else if (args.includes('--passphrase')) {
    if (!process.stdin.isTTY) { out.fail('--passphrase needs a terminal'); return EXIT.USAGE }
    const a = readHidden('New passphrase for the secrets key: ')
    const b = readHidden('Same passphrase again: ')
    if (!a || a !== b) { out.fail(a ? 'the passphrases differ' : 'empty passphrase'); return EXIT.USAGE }
    store = { kind: 'passphrase', passphrase: a }
  } else if (kf >= 0) {
    if (!args[kf + 1]) { out.fail('--key-file needs a path'); return EXIT.USAGE }
    store = { kind: 'file', path: args[kf + 1] }
  }
  try {
    const k = await createKey(f, store)
    writeSecretsBlock(f.root, [k.recipient], `${f.name} key (airstack secrets init)`)
    out.ok(`new key stored: ${k.where}`)
    out.ok('airstack.yaml: secrets.encryption: age, with the public key')
    out.next('airstack secrets encrypt              (encrypt the existing values)')
    out.next('airstack secrets status --test        (check that this machine can unlock)')
    if (store.kind === 'file') out.next(`optional, 1Password: op document create ${k.where} --title airstack-${f.name}; then set keyCommand: op document get airstack-${f.name} (docs/SECRETS.md) and delete the file`)
    out.next('back up the key: without it the secrets cannot be read again')
    return EXIT.OK
  } catch (e) {
    out.fail(e instanceof Error ? e.message : String(e))
    return EXIT.FAIL
  }
}
