/**
 * airstack fleet list | show <machine> | config <machine> [<instance>] | check [<machine>...] | images
 * Read-only views of the fleet repo. Secrets are never printed (`${NAME}` is shown instead).
 */

import { relative } from 'node:path'
import { loadFleet, loadMachine, selectTargets, type Fleet, type HostConfig, type Issue, type Machine } from '../lib/fleet.js'
import { checkPluginScopes } from '../lib/fleet-check.js'
import { lintMachine } from '../lib/fleet-lint.js'
import { isPlainObject, joinPath } from '../lib/merge.js'
import { EXIT, type Output } from '../lib/output.js'
import { secretsFile, upsertSecret } from '../lib/secrets-writer.js'
import type { PluginCommand } from '../types.js'

export const FLEET_USAGE = `Usage: airstack fleet <command>

  list                          machines and their stack instances
  show <machine>                resolved machine summary
  config <machine> [<instance>] merged config, each key tagged with where it came from
  check [<machine>...]          validate the fleet offline (refs, scopes, secrets, names, users, ports, networks)
  access <machine> [--apply]    login access: console user, su, SSH admin password (plan; --apply changes it)
  link <from> <to> [--apply]    let a dev user on <from> log in to <to> over the tailnet (<machine>[:<user>])
  images [<machine>...]         image per service: fleet config, running, newest tag (--offline: config only)
  plugin <machine> <ref> [args] run a plugin command for that machine (e.g. airstack/cloudflare verify)
  update [<machine>...]         put the pinned airstack version on machines (airstack.yaml)
  install <version> <machine>... put a given airstack version on machines

Patterns ('airstack-*') and --all work where a machine list is accepted. Quote patterns.
Container logs: airstack ssh <machine> -- sudo docker logs --tail 100 <container>`

export async function fleetCommand(args: string[], fleetPath: string, out: Output): Promise<number> {
  const [sub, ...rest] = args
  // These connect to machines, so they need the real secret values (unlock first).
  const online = ['access', 'link', 'plugin', 'update', 'install'].includes(sub) || (sub === 'images' && !rest.includes('--offline'))
  if (online) {
    const { ensureUnlocked } = await import('../lib/secrets/gate.js')
    if (!(await ensureUnlocked(fleetPath, out))) return EXIT.FAIL
  }
  const fleet = loadFleet(fleetPath)
  switch (sub) {
    case 'list': return list(fleet, out)
    case 'show': return show(fleet, rest, out)
    case 'config': return config(fleet, rest, out)
    case 'check': return check(fleet, rest, out)
    case 'plugin': return pluginCmd(fleet, rest, out)
    case 'access': return (await import('./fleet-access.js')).fleetAccess(fleet, rest, out)
    case 'link': return (await import('./fleet-link.js')).fleetLink(fleet, rest, out)
    case 'images': return (await import('./fleet-images.js')).fleetImages(fleet, rest, out)
    case 'update': return (await import('./fleet-rollout.js')).fleetUpdate(fleet, rest, out)
    case 'install': return (await import('./fleet-rollout.js')).fleetInstall(fleet, rest, out)
    case undefined: case '--help': case '-h':
      out.info(FLEET_USAGE)
      return sub ? EXIT.OK : EXIT.USAGE
    default:
      out.fail(`unknown fleet command: ${sub}`)
      out.next('airstack fleet --help')
      return EXIT.USAGE
  }
}

function list(fleet: Fleet, out: Output): number {
  out.info(`fleet ${fleet.name}  (${fleet.root})${fleet.versionPin ? `  pins airstack ${fleet.versionPin}` : ''}`)
  if (fleet.machines.length === 0) {
    out.warn('no machines (add machines/<name>.yaml)')
    return out.code()
  }
  for (const ref of fleet.machines) {
    const m = loadMachine(fleet, ref.name)
    const fails = m.issues.filter((i) => i.level === 'fail').length
    const inst = m.instances.map((i) => (i.ref === i.name ? i.name : `${i.name}=${i.ref}`)).join(' ')
    const dh = m.displayHost.host as HostConfig
    const addr = dh.ip || dh.hostname
    out.info(`${ref.name.padEnd(20)} ${addr.padEnd(28)} ${inst || '(no stacks)'}${fails ? `   [${fails} problem(s): airstack fleet check ${ref.name}]` : ''}`)
  }
  return out.code()
}

function oneMachine(fleet: Fleet, args: string[], out: Output, usage: string): Machine | undefined {
  const name = args[0]
  if (!name) {
    out.fail(`usage: ${usage}`)
    return undefined
  }
  if (!fleet.machines.some((m) => m.name === name)) {
    out.fail(`no machine '${name}' in ${fleet.root}/machines`)
    out.next('airstack fleet list')
    return undefined
  }
  return loadMachine(fleet, name)
}

async function show(fleet: Fleet, args: string[], out: Output): Promise<number> {
  const m = oneMachine(fleet, args, out, 'airstack fleet show <machine>')
  if (!m) return EXIT.USAGE
  const h = m.displayHost.host as HostConfig // display copy: secrets stay ${NAME}
  out.info(`machine  ${m.name}  (${relative(fleet.root, m.file)})`)
  out.info(`host     ${h.ip || '-'}  hostname ${h.hostname}  tz ${h.timezone || '-'}`)
  out.info(`ssh      ${h.ssh.user}@${h.ip || h.hostname}:${h.ssh.port}  (fresh box: ${h.ssh.bootstrapUser}@:${h.ssh.bootstrapPort}; ${h.ssh.expose})`)
  out.info(`users    sudo ${h.users.sudo}  stack ${h.users.stack}  dev ${h.users.dev.join(',') || '-'}`)
  out.info(`root     ${m.root}`)
  out.info(`plugins  ${Object.keys(m.plugins).join(' ') || '-'}`)
  for (const i of m.instances) {
    out.info(`stack    ${i.name}  <- ${i.ref}  user ${i.user} (${i.userKind})  dir ${i.installDir}  project ${i.composeProject}`)
  }
  printIssues(fleet, [...m.issues, ...(await lintMachine(fleet, m))], out)
  return out.code()
}

function config(fleet: Fleet, args: string[], out: Output): number {
  const m = oneMachine(fleet, args, out, 'airstack fleet config <machine> [<instance>]')
  if (!m) return EXIT.USAGE
  const instName = args[1]
  if (!instName) {
    const mFile = relative(fleet.root, m.file)
    flatten(m.displayHost, '', (k, v) => out.info(`${k} = ${fmt(v)}   [machine:${mFile}]`))
    flatten({ plugins: m.displayPlugins }, '', (k, v) => out.info(`${k} = ${fmt(v)}   [machine:${mFile}]`))
    out.info(`stacks = ${m.instances.map((i) => i.name).join(', ') || '-'}`)
    if (m.instances.length) out.next(`airstack fleet config ${m.name} <instance>`)
  } else {
    const inst = m.instances.find((i) => i.name === instName)
    if (!inst) {
      out.fail(`no stack instance '${instName}' on ${m.name} (have: ${m.instances.map((i) => i.name).join(', ') || 'none'})`)
      return EXIT.USAGE
    }
    out.info(`# ${m.name}/${inst.name} <- ${inst.ref}  (secrets shown as \${NAME})`)
    flatten(inst.display, '', (k, v) => out.info(`${k} = ${fmt(v)}   [${originOf(inst.origins, k)}]`))
  }
  printIssues(fleet, m.issues, out)
  return out.code()
}

async function check(fleet: Fleet, args: string[], out: Output): Promise<number> {
  const all = args.includes('--all') || args.filter((a) => !a.startsWith('-')).length === 0
  const names = fleet.machines.map((m) => m.name)
  const { selected, unmatched } = selectTargets(names, args.filter((a) => !a.startsWith('-')), all)
  printIssues(fleet, fleet.issues, out)
  for (const u of unmatched) out.fail(`no machine matches '${u}'`)
  for (const name of selected) {
    const m = loadMachine(fleet, name)
    const issues = [...m.issues, ...(await checkPluginScopes(fleet, m)), ...(await lintMachine(fleet, m))]
    printIssues(fleet, issues, out)
    const f = issues.filter((i) => i.level === 'fail').length
    const w = issues.filter((i) => i.level === 'warn').length
    if (f === 0) out.ok(`${name}: ${m.instances.length} stack instance(s), ${Object.keys(m.plugins).length} machine plugin(s)${w ? `, ${w} warning(s)` : ''}`)
  }
  if (selected.length === 0 && unmatched.length === 0) out.warn('no machines to check')
  return out.code()
}

// ── helpers ─────────────────────────────────────────────────────────────────

function printIssues(_fleet: Fleet, issues: Issue[], out: Output) {
  for (const i of issues) {
    const where = i.key ? `${i.file} ${i.key}` : i.file
    if (i.level === 'fail') out.fail(`${where}: ${i.message}`)
    else out.warn(`${where}: ${i.message}`)
  }
}

function flatten(node: unknown, path: string, emit: (k: string, v: unknown) => void) {
  if (isPlainObject(node) && Object.keys(node).length > 0) {
    for (const [k, v] of Object.entries(node)) flatten(v, joinPath(path, k), emit)
  } else {
    emit(path, node)
  }
}

function fmt(v: unknown): string {
  if (typeof v === 'string') return /^[\w./:@${}-]*$/.test(v) && v !== '' ? v : JSON.stringify(v)
  return JSON.stringify(v)
}

/** Origin of a leaf, or of its nearest recorded ancestor (lists and empty maps are leaves). */
function originOf(origins: Map<string, string>, key: string): string {
  let k = key
  while (k) {
    const o = origins.get(k)
    if (o) return o
    const cut = Math.max(k.lastIndexOf('.'), k.lastIndexOf('['))
    k = cut > 0 ? k.slice(0, cut) : ''
  }
  return '?'
}

/** One plugin command a unit offers: the ref and unit it comes from. */
export interface PluginCommandOffer { ref: string; unit: string; command: string }

export type PluginPick =
  | { ok: true; offer: PluginCommandOffer; args: string[]; deprecated?: string }
  | { ok: false; message: string; list?: string[] }

/**
 * Pick the command for `fleet plugin <machine> <ref> [<command>] [args]` (--unit already applied).
 * A plugin with one command takes the args directly (airstack/tailscale status); with several, the
 * first arg names the command. The old form `<command> [args]` still works when exactly one
 * plugin offers that command (with a warning); when several do, it fails and lists them.
 */
export function pickPluginCommand(offers: PluginCommandOffer[], args: string[]): PluginPick {
  const [first, ...rest] = args
  const byRef = offers.filter((o) => o.ref === first)
  const listAll = offers.map((o) => `${o.ref} ${o.command}  (${o.unit})`)
  if (byRef.length > 0) {
    const units = [...new Set(byRef.map((o) => o.unit))]
    if (units.length > 1) return { ok: false, message: `${first} is used by several units (${units.join(', ')}): add --unit <name>` }
    if (byRef.length === 1) {
      const skip = rest[0] === byRef[0].command ? 1 : 0 // also accept the explicit command name
      return { ok: true, offer: byRef[0], args: rest.slice(skip) }
    }
    const hit = byRef.find((o) => o.command === rest[0])
    if (hit) return { ok: true, offer: hit, args: rest.slice(1) }
    return { ok: false, message: `${first} has several commands: name one`, list: byRef.map((o) => `${o.ref} ${o.command}`) }
  }
  const byCmd = offers.filter((o) => o.command === first)
  if (byCmd.length === 1) {
    const o = byCmd[0]
    return { ok: true, offer: o, args: rest, deprecated: `'fleet plugin <machine> ${first}' is the old form: use 'fleet plugin <machine> ${o.ref}${offers.filter((x) => x.ref === o.ref).length > 1 ? ` ${o.command}` : ''} …'` }
  }
  if (byCmd.length > 1 && new Set(byCmd.map((o) => o.ref)).size === 1) {
    return { ok: false, message: `${byCmd[0].ref} is used by several units (${byCmd.map((o) => o.unit).join(', ')}): add --unit <name>` }
  }
  if (byCmd.length > 1) {
    return { ok: false, message: `several plugins have a command '${first}': name the plugin ref`, list: byCmd.map((o) => `${o.ref} ${o.command}  (${o.unit})`) }
  }
  return { ok: false, message: `no plugin '${first}' with commands on this machine`, list: listAll }
}

/** Run a plugin command (airstack/cloudflare verify, airstack/tailscale status, …) for one machine. */
async function pluginCmd(fleet: Fleet, args: string[], out: Output): Promise<number> {
  const USAGE = 'airstack fleet plugin <machine> <ref> [<command>] [args] [--unit <name>]'
  const pos: string[] = []
  let unitName = ''
  // --unit is only read before the plugin args start (after <machine> <ref>).
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--unit' && pos.length < 2) unitName = args[++i] ?? ''
    else pos.push(args[i])
  }
  const [name, ...cmdArgs] = pos
  if (!name || cmdArgs.length === 0) {
    out.fail(`usage: ${USAGE}`)
    return EXIT.USAGE
  }
  const m = oneMachine(fleet, [name], out, USAGE)
  if (!m) return EXIT.USAGE
  if (m.issues.some((i) => i.level === 'fail')) {
    printIssues(fleet, m.issues, out)
    return EXIT.FAIL
  }
  const { buildUnits } = await import('../lib/units.js')
  const { loadPluginRef } = await import('../lib/fleet-check.js')
  const { createRemoteExecutor, sshConfigFromHost } = await import('../lib/ssh.js')
  const units = buildUnits(fleet, m).filter((u) => !unitName || u.name === unitName)
  if (unitName && units.length === 0) {
    out.fail(`${m.name}: no unit '${unitName}'`)
    return EXIT.USAGE
  }
  const offers: PluginCommandOffer[] = []
  const loaded = new Map<string, { unit: (typeof units)[number]; cmd: PluginCommand }>()
  for (const unit of units) {
    for (const { ref, config } of unit.pluginRefs) {
      const { plugin } = await loadPluginRef(fleet.root, ref, config)
      for (const [command, cmd] of Object.entries(plugin.commands ?? {})) {
        offers.push({ ref, unit: unit.name, command })
        loaded.set(`${unit.name}\0${ref}\0${command}`, { unit, cmd })
      }
    }
  }
  const pick = pickPluginCommand(offers, cmdArgs)
  if (!pick.ok) {
    out.fail(`${m.name}: ${pick.message}`)
    for (const l of pick.list ?? []) out.info(`  ${l}`)
    return EXIT.USAGE
  }
  if (pick.deprecated) out.warn(pick.deprecated)
  const { unit, cmd } = loaded.get(`${pick.offer.unit}\0${pick.offer.ref}\0${pick.offer.command}`)!
  const ssh = sshConfigFromHost(unit.config.host)
  await cmd.run(pick.args, {
    config: unit.config,
    ssh,
    remote: ssh.host ? createRemoteExecutor(ssh) : undefined,
    log: { error: console.error, warn: console.warn, info: console.log, debug: () => {} },
    projectRoot: unit.projectRoot,
    sharedPaths: unit.sharedPaths,
    updateConfig: (dotPath: string) => {
      throw new Error(`updateConfig(${dotPath}) is not supported for fleet machines yet: put the value in .airstack/secrets/${m.name}.jsonc`)
    },
    saveSecret: async (key: string, value: string) => {
      await upsertSecret(fleet.root, m.name, key, value)
      return relative(process.cwd(), secretsFile(fleet.root, m.name))
    },
  })
  return EXIT.OK // the old form only warns: scripts with set -e keep working
}
