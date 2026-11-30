/**
 * airstack fleet access <machine> [--apply] [--reset-password]
 *
 * Login access on one machine, from host.console / host.su / host.ssh.password (docs/ACCESS.md).
 * Without --apply it only shows the plan. Plain deploy never changes login access.
 */

import { loadMachine, type Fleet } from '../lib/fleet.js'
import { accessRun } from '../lib/access/apply.js'
import { EXIT, type Output } from '../lib/output.js'

export async function fleetAccess(fleet: Fleet, args: string[], out: Output): Promise<number> {
  const name = args.find((a) => !a.startsWith('-'))
  const unknown = args.filter((a) => a.startsWith('-') && !['--apply', '--reset-password'].includes(a))
  if (!name || unknown.length) {
    out.fail(`usage: airstack fleet access <machine> [--apply] [--reset-password]${unknown.length ? ` (unknown: ${unknown.join(' ')})` : ''}`)
    return EXIT.USAGE
  }
  if (!fleet.machines.some((m) => m.name === name)) {
    out.fail(`no machine '${name}' in ${fleet.root}/machines`)
    return EXIT.USAGE
  }
  const m = loadMachine(fleet, name)
  const fails = m.issues.filter((i) => i.level === 'fail')
  if (fails.length) {
    for (const i of fails) out.fail(`${i.file}${i.key ? ` ${i.key}` : ''}: ${i.message}`)
    out.next(`airstack fleet check ${name}`)
    return EXIT.FAIL
  }
  const apply = args.includes('--apply')
  out.info(`${name}: login access ${apply ? '(apply)' : '(plan only; --apply changes the machine)'}`)
  const r = await accessRun(fleet, m, { apply, resetPassword: args.includes('--reset-password') })
  for (const l of r.lines) {
    const text = `${name}: ${l.text}`
    if (l.level === 'ok') out.ok(text)
    else if (l.level === 'next') out.next(text)
    else if (l.level === 'warn') out.warn(text)
    else out.fail(text)
  }
  if (!r.ok) return EXIT.FAIL
  if (!apply) out.next(`airstack fleet access ${name} --apply`)
  return out.code()
}
