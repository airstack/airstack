// airstack secrets get: one value on stdout, messages on stderr, --copy, no file writes.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmpDir } from '../helpers'
import { newKeyPair } from '../../../cli/lib/secrets/age'
import { clearUnlockCache } from '../../../cli/lib/secrets/unlock'
import { upsertSecret, writeRaw } from '../../../cli/lib/secrets-writer'
import { secretsGet } from '../../../cli/commands/secrets-get'
import { Output } from '../../../cli/lib/output'

let root = ''
let cfgDir = ''
let binDir = ''
const savedPath = process.env.PATH
const fleet = () => ({ root, name: 'acme', machines: [{ name: 'web-1' }] })

async function run(args: string[]) {
  const err = new Output(() => {})
  let stdout = ''
  const code = await secretsGet(fleet(), args, { err, write: (s) => { stdout += s } })
  return { code, stdout, stderr: err.lines.join('\n') }
}

/** Every file under the fleet root with its mtime, to prove nothing was written. */
function snapshot(dir = root): Record<string, number> {
  const out: Record<string, number> = {}
  for (const n of readdirSync(dir, { recursive: true }) as string[]) {
    const p = join(dir, n)
    out[n] = statSync(p).mtimeMs
  }
  return out
}

beforeEach(() => {
  root = makeTmpDir('secrets-get')
  cfgDir = makeTmpDir('secrets-get-cfg')
  binDir = makeTmpDir('secrets-get-bin')
  process.env.AIRSTACK_CONFIG_DIR = cfgDir
  delete process.env.AIRSTACK_SECRETS_KEY
  writeFileSync(join(cfgDir, 'config.yaml'), 'fleets:\n  acme:\n    unlock: [env]\n')
  mkdirSync(join(root, '.airstack/secrets'), { recursive: true })
  writeFileSync(join(root, 'airstack.yaml'), 'fleet:\n  name: acme\n')
  clearUnlockCache()
})
afterEach(() => {
  for (const d of [root, cfgDir, binDir]) rmSync(d, { recursive: true, force: true })
  delete process.env.AIRSTACK_SECRETS_KEY
  process.env.PATH = savedPath
})

async function encrypted(values: Record<string, string>, file = 'web-1') {
  const kp = await newKeyPair()
  writeFileSync(join(root, 'airstack.yaml'), `fleet:\n  name: acme\nsecrets:\n  encryption: age\n  recipients: [${kp.recipient}]\n`)
  for (const [k, v] of Object.entries(values)) await upsertSecret(root, file, k, v)
  return kp
}

describe('secrets get', () => {
  it('plaintext value: printed as is, nothing else on stdout', async () => {
    writeRaw(root, 'web-1', 'TOKEN', 'plain-value 1')
    expect(await run(['web-1', 'TOKEN'])).toEqual({ code: 0, stdout: 'plain-value 1\n', stderr: '' })
  })

  it('encrypted value: unlocks with the key, decrypts, writes no file', async () => {
    const kp = await encrypted({ KVMROOT_PASSWORD: 's3cret pw', OTHER: 'x' })
    expect(readFileSync(join(root, '.airstack/secrets/web-1.jsonc'), 'utf8')).not.toContain('s3cret')
    process.env.AIRSTACK_SECRETS_KEY = kp.identity
    const before = snapshot()
    expect(await run(['web-1', 'KVMROOT_PASSWORD'])).toEqual({ code: 0, stdout: 's3cret pw\n', stderr: '' })
    expect(snapshot()).toEqual(before)
    expect(readFileSync(join(root, '.airstack/secrets/web-1.jsonc'), 'utf8')).not.toContain('s3cret')
  })

  it('_fleet file works', async () => {
    writeRaw(root, '_fleet', 'SHARED', 'abc')
    expect((await run(['_fleet', 'SHARED'])).stdout).toBe('abc\n')
  })

  it('encrypted value without a key: exit 2, lists what it tried', async () => {
    await encrypted({ T: 'v' })
    const r = await run(['web-1', 'T'])
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
    expect(r.stderr).toMatch(/^fail no key found/)
    expect(r.stderr).toContain('AIRSTACK_SECRETS_KEY not set')
  })

  it('a key of another fleet: exit 2, names the value', async () => {
    await encrypted({ T: 'v' })
    process.env.AIRSTACK_SECRETS_KEY = (await newKeyPair()).identity
    const r = await run(['web-1', 'T'])
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/cannot decrypt T in \.airstack\/secrets\/web-1\.jsonc/)
  })

  it('missing file or name: exit 2, one line naming the file and key', async () => {
    let r = await run(['web-1', 'TOKEN'])
    expect(r).toEqual({ code: 2, stdout: '', stderr: 'fail .airstack/secrets/web-1.jsonc not found' })
    writeRaw(root, 'web-1', 'OTHER', 'x')
    r = await run(['web-1', 'TOKEN'])
    expect(r).toEqual({ code: 2, stdout: '', stderr: 'fail no TOKEN in .airstack/secrets/web-1.jsonc or .airstack/secrets/_fleet.jsonc' })
  })

  it('a machine falls back to _fleet like deploy; the machine file wins', async () => {
    writeRaw(root, '_fleet', 'SHARED', 'fleet-value')
    expect((await run(['web-1', 'SHARED'])).stdout).toBe('fleet-value\n')
    writeRaw(root, 'web-1', 'SHARED', 'machine-value')
    expect((await run(['web-1', 'SHARED'])).stdout).toBe('machine-value\n')
  })

  it('multi-line value and trailing newline: printed exactly, plus one newline', async () => {
    writeRaw(root, 'web-1', 'PEM', 'line1\nline2\n')
    expect((await run(['web-1', 'PEM'])).stdout).toBe('line1\nline2\n\n')
  })

  it('path-like machine names are usage errors', async () => {
    for (const m of ['../x', '/etc/passwd', 'a/b']) expect((await run([m, 'T'])).code, m).toBe(3)
  })

  it('usage errors and an unknown machine: exit 3', async () => {
    for (const args of [[], ['web-1'], ['web-1', 'lower'], ['Web', 'T'], ['web-1', 'T', 'extra'], ['web-1', 'T', '--bogus']]) {
      const r = await run(args)
      expect(r.code, args.join(' ')).toBe(3)
      expect(r.stderr).toMatch(/^fail usage: airstack secrets get/)
    }
    const r = await run(['db-9', 'T'])
    expect(r).toEqual({ code: 3, stdout: '', stderr: "fail no machine 'db-9' (use _fleet for fleet-wide secrets)" })
  })

  it('--copy: value to pbcopy, ok line on stderr, nothing on stdout', async () => {
    const got = join(binDir, 'clip')
    writeFileSync(join(binDir, 'pbcopy'), `#!/bin/sh\ncat > '${got}'\n`)
    chmodSync(join(binDir, 'pbcopy'), 0o755)
    process.env.PATH = `${binDir}:/usr/bin:/bin`
    writeRaw(root, 'web-1', 'TOKEN', 'clip-me')
    expect(await run(['web-1', 'TOKEN', '--copy'])).toEqual({ code: 0, stdout: '', stderr: 'ok   copied TOKEN to the clipboard' })
    expect(readFileSync(got, 'utf8')).toBe('clip-me')
  })

  it('--copy without pbcopy: fails clearly, prints no value', async () => {
    process.env.PATH = binDir
    writeRaw(root, 'web-1', 'TOKEN', 'clip-me')
    const r = await run(['web-1', 'TOKEN', '--copy'])
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
    expect(r.stderr).toBe('fail pbcopy not found (--copy needs macOS): TOKEN was not copied')
  })
})
