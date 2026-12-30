/**
 * airstack fleet link <from>[:<user>] <to>[:<user>] [--apply]
 *
 * Lets a dev user on one machine log in over SSH as a dev user on another machine, over the tailnet
 * (docs/ACCESS.md). Without --apply it only shows the plan. Steps with --apply:
 *   1. source: make a key pair for the dev user (the private key never leaves the source)
 *   2. fleet:  add the public key to host.ssh.authorizedKeys of the target's machine file
 *   3. target: airstack fleet access <to> --apply (backup, rollback timer, new-login proof)
 *   4. source: write the ssh alias and the target's host key
 *   5. source: log in as a test
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import { loadMachine, type Fleet, type Machine } from '../lib/fleet.js'
import { accessRun, type AccessLine } from '../lib/access/apply.js'
import { addKeyEntry, devUser, entryLines, findEntry, LINK_OPTIONS, parseEndpoint, runSource, valueOf } from '../lib/access/link.js'
import { buildUnits } from '../lib/units.js'
import { createRemoteExecutor, sshConfigFromHost } from '../lib/ssh.js'
import { EXIT, type Output } from '../lib/output.js'

const USAGE = 'airstack fleet link <from>[:<user>] <to>[:<user>] [--apply]'
const HOST_KEY_RE = /^ssh-ed25519 [A-Za-z0-9+/]+={0,3}/
const IP4_RE = /^\d{1,3}(\.\d{1,3}){3}$/

export async function fleetLink(fleet: Fleet, args: string[], out: Output): Promise<number> {
  const unknown = args.filter((a) => a.startsWith('-') && a !== '--apply')
  const names = args.filter((a) => !a.startsWith('-'))
  const ends = names.map(parseEndpoint)
  if (names.length !== 2 || unknown.length || !ends[0] || !ends[1]) {
    out.fail(`usage: ${USAGE}${unknown.length ? ` (unknown: ${unknown.join(' ')})` : ''}`)
    return EXIT.USAGE
  }
  const [a, b] = [ends[0], ends[1]]
  if (a.machine === b.machine) {
    out.fail('the two machines must be different')
    return EXIT.USAGE
  }
  for (const e of [a, b]) {
    if (fleet.machines.some((m) => m.name === e.machine)) continue
    out.fail(`no machine '${e.machine}' in ${fleet.root}/machines`)
    return EXIT.USAGE
  }
  const src = loadMachine(fleet, a.machine)
  let dst = loadMachine(fleet, b.machine)
  if (hasFails(src, out) || hasFails(dst, out)) return EXIT.FAIL
  const su = devUser(src, a.user)
  const du = devUser(dst, b.user)
  for (const u of [su, du]) if ('error' in u) out.fail(u.error)
  if ('error' in su || 'error' in du) return EXIT.USAGE

  const apply = args.includes('--apply')
  const link = `${su.user}@${src.name} -> ${du.user}@${dst.name}`
  out.info(`${link} ${apply ? '(apply)' : '(plan only; --apply makes the changes)'}`)

  // Both machines: the tailnet address. Target: its host key, over the admin's trusted connection.
  const onSrc = remoteFor(fleet, src)
  const onDst = remoteFor(fleet, dst)
  const [srcInfo, dstInfo] = await Promise.all([
    onSrc.run('echo "IP=$(tailscale ip -4 2>/dev/null | head -n 1)"'),
    onDst.run('echo "IP=$(tailscale ip -4 2>/dev/null | head -n 1)"; echo "HOST_KEY=$(cat /etc/ssh/ssh_host_ed25519_key.pub)"'),
  ])
  let bad = false
  for (const [m, r] of [[src, srcInfo], [dst, dstInfo]] as const) {
    if (r.exitCode !== 0) { out.fail(`${m.name}: SSH failed: ${r.stderr.trim().split('\n').pop() ?? ''}`); bad = true; continue }
    if (IP4_RE.test(valueOf(r.stdout, 'IP'))) continue
    out.fail(`${m.name}: not on the tailnet. A link works only over Tailscale`)
    out.next(`airstack deploy ${m.name} --install --step tailscale`)
    bad = true
  }
  if (bad) return EXIT.FAIL
  const from = valueOf(srcInfo.stdout, 'IP')
  const address = valueOf(dstInfo.stdout, 'IP')
  const hostKey = HOST_KEY_RE.exec(valueOf(dstInfo.stdout, 'HOST_KEY'))?.[0]
  if (!hostKey) {
    out.fail(`${dst.name}: no ed25519 host key in /etc/ssh/ssh_host_ed25519_key.pub`)
    return EXIT.FAIL
  }

  const file = relative(fleet.root, dst.file)
  const base = { ALIAS: dst.name, COMMENT: `${su.user}@${src.name}-to-${du.user}@${dst.name}` }
  if (!apply) {
    const shown = await runSource(onSrc, su.user, { STEP: 'show', ...base })
    if (!shown.ok) { out.fail(`${src.name}: cannot run as ${su.user}: ${shown.err}`); return EXIT.FAIL }
    const pub = valueOf(shown.out, 'PUB')
    if (pub) out.ok(`${src.name}: ${su.user} has the key ~/.ssh/airstack/${dst.name}_ed25519`)
    else out.next(`${src.name}: would make the key ~/.ssh/airstack/${dst.name}_ed25519 for ${su.user}`)
    if (pub && findEntry(readFileSync(dst.file, 'utf8'), du.user, pub)) out.ok(`${file}: the key is in host.ssh.authorizedKeys.${du.user}`)
    else out.next(`${file}: would add the key to host.ssh.authorizedKeys.${du.user}, from ${from} only`)
    out.next(`${dst.name}: would run fleet access --apply. It also applies the other login settings of the file:`)
    // The plan must show the machine as it would be with the new key, also before the key exists.
    if (!pub || !findEntry(readFileSync(dst.file, 'utf8'), du.user, pub)) {
      const keys = (dst.host.access.sshKeys ??= {})
      ;(keys[du.user] ??= []).push({ key: pub || `ssh-ed25519 AAAA ${base.COMMENT}`, from: [from], options: [...LINK_OPTIONS], forward: [] })
    }
    const plan = await accessRun(fleet, dst, { apply: false })
    print(plan.lines, dst.name, out)
    out.next(`${src.name}: would write the ssh alias '${dst.name}' for ${su.user} (${du.user}@${address}:${dst.host.ssh.port})`)
    out.next(`airstack fleet link ${names.join(' ')} --apply`)
    return plan.ok ? out.code() : EXIT.FAIL
  }

  // 1. The key pair, on the source.
  const made = await runSource(onSrc, su.user, { STEP: 'key', ...base })
  const pub = valueOf(made.out, 'PUB')
  if (!made.ok || !pub) {
    out.fail(`${src.name}: cannot make the key as ${su.user}: ${made.err}`)
    return EXIT.FAIL
  }
  out.ok(`${src.name}: ${su.user} has the key ~/.ssh/airstack/${dst.name}_ed25519`)

  // 2. The machine file of the target.
  const text = readFileSync(dst.file, 'utf8')
  const have = findEntry(text, du.user, pub)
  if (have) {
    out.ok(`${file}: the key is in host.ssh.authorizedKeys.${du.user}`)
    if (have.from.length && !have.from.includes(from)) out.warn(`${file}: the key's from: does not list ${from}, the tailnet address of ${src.name} now`)
  } else {
    const next = addKeyEntry(text, du.user, pub, from)
    if (!next) {
      out.fail(`${file}: cannot edit this YAML layout safely. Add this under host.ssh.authorizedKeys.${du.user}, then run the command again:`)
      for (const l of entryLines(pub, from)) out.info(`  ${l}`)
      return EXIT.FAIL
    }
    writeFileSync(dst.file, next)
    dst = loadMachine(fleet, dst.name)
    if (hasFails(dst, out)) {
      writeFileSync(dst.file, text)
      out.fail(`${file}: the new entry is not valid; the file is as before`)
      return EXIT.FAIL
    }
    out.ok(`${file}: added the key to host.ssh.authorizedKeys.${du.user}, from ${from} only`)
  }

  // 3. The target.
  const acc = await accessRun(fleet, dst, { apply: true })
  print(acc.lines, dst.name, out)
  if (!acc.ok) return EXIT.FAIL

  // 4. The alias, then 5. a real login.
  const alias = await runSource(onSrc, su.user, {
    STEP: 'alias', ...base, ADDRESS: address, PORT: String(dst.host.ssh.port), TARGET_USER: du.user, HOST_KEY: hostKey,
  })
  if (!alias.ok) {
    out.fail(`${src.name}: cannot write the ssh alias: ${alias.err}`)
    return EXIT.FAIL
  }
  out.ok(`${src.name}: ssh alias '${dst.name}' for ${su.user} (~/.ssh/airstack/${dst.name}.conf)`)
  if (alias.out.includes('INCLUDED')) out.ok(`${src.name}: added the Include line to ~/.ssh/config of ${su.user}`)
  const t = await runSource(onSrc, su.user, { STEP: 'test', ...base })
  if (!t.ok || valueOf(t.out, 'LOGIN') !== du.user) {
    out.fail(`${link}: the test login failed: ${t.err.split('\n').pop() || 'no answer'}`)
    out.next(`Check that the tailnet policy allows ${from} -> ${address} tcp:${dst.host.ssh.port}, then run the command again`)
    return EXIT.FAIL
  }
  out.ok(`${link}: login works. On ${src.name}, as ${su.user}: ssh ${dst.name}`)
  if (!have) out.next(`commit ${file} in the fleet repo`)
  return out.code()
}

const remoteFor = (fleet: Fleet, m: Machine) => createRemoteExecutor(sshConfigFromHost(buildUnits(fleet, m)[0].config.host))

function hasFails(m: Machine, out: Output): boolean {
  const fails = m.issues.filter((i) => i.level === 'fail')
  for (const i of fails) out.fail(`${i.file}${i.key ? ` ${i.key}` : ''}: ${i.message}`)
  return fails.length > 0
}

function print(lines: AccessLine[], name: string, out: Output): void {
  for (const l of lines) out[l.level](`${name}: ${l.text}`)
}
