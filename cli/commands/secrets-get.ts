/**
 * airstack secrets get <machine|_fleet> <NAME> [--copy] — print one secret value.
 *
 * stdout gets only the value and a newline, so `| pbcopy` works. Every message goes to stderr.
 * --copy puts the value on the clipboard (macOS pbcopy) and prints nothing on stdout.
 * Never writes a file. docs/SECRETS.md.
 */

import { spawnSync } from 'node:child_process'
import { writeSync } from 'node:fs'
import { getSecret } from '../lib/secrets/get.js'
import { EXIT, Output } from '../lib/output.js'

export interface GetIO {
  /** Messages (ok/fail/->). Default: stderr. */
  err?: Output
  /** The value. Default: fd 1, written synchronously so process.exit cannot cut it. */
  write?: (s: string) => void
}

export async function secretsGet(fleet: { root: string; name: string; machines: { name: string }[] }, args: string[], io: GetIO = {}): Promise<number> {
  const err = io.err ?? new Output((l) => console.error(l))
  const write = io.write ?? ((s: string) => { writeSync(1, s) })
  const unknown = args.filter((a) => a.startsWith('-') && a !== '--copy')
  const [file, name, extra] = args.filter((a) => !a.startsWith('-'))
  if (unknown.length || extra || !file || !name || !/^[A-Z][A-Z0-9_]*$/.test(name) || !/^[a-z0-9_][a-z0-9_-]*$/.test(file)) {
    err.fail('usage: airstack secrets get <machine|_fleet> <NAME> [--copy]   (NAME: capital letters, digits, _)')
    return EXIT.USAGE
  }
  if (file !== '_fleet' && !fleet.machines.some((m) => m.name === file)) {
    err.fail(`no machine '${file}' (use _fleet for fleet-wide secrets)`)
    return EXIT.USAGE
  }
  const r = await getSecret(fleet, file, name, { interactive: true })
  if (!r.ok) {
    err.fail(r.message)
    for (const t of r.tried) err.info(`  ${t}`)
    return EXIT.FAIL
  }
  if (!args.includes('--copy')) {
    write(`${r.value}\n`)
    return EXIT.OK
  }
  const p = spawnSync('pbcopy', [], { input: r.value, stdio: ['pipe', 'ignore', 'pipe'] })
  if (p.error || p.status !== 0) {
    const why = (p.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? 'pbcopy not found (--copy needs macOS)' : `pbcopy failed (exit ${p.status})`
    err.fail(`${why}: ${name} was not copied`)
    return EXIT.FAIL
  }
  err.ok(`copied ${name} to the clipboard`)
  return EXIT.OK
}
