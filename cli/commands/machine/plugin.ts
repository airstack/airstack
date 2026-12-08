/**
 * machine plugin — node commands of the plugins this machine uses.
 *
 *   airstack machine plugin                         list plugin refs and their commands
 *   airstack machine plugin <ref> <command> [args]  run one (e.g. airstack/pmg check)
 *   airstack machine plugin --checks [--auto-repair] [--deep]
 *                                                   every plugin check (host_alerter.sh calls this)
 *
 * The ref is the one in the machine file (airstack/pmg), so a fleet plugin and a built-in with the
 * same name never clash. When two units use the same ref, --unit <name> picks one.
 */

import { DEFAULT_MANIFEST_DIR } from '../../lib/paths.js'
import { EXIT, type Output } from '../../lib/output.js'
import { BUILTIN_PREFIX, enabledPlugins, nodeModule, type EnabledPlugin } from '../../node/plugins.js'
import { findUnit, type NodeInfo } from '../../node/units.js'

export const PLUGIN_USAGE = `Usage: airstack machine plugin <ref> <command> [args] [--unit <name>]
       airstack machine plugin --checks [--auto-repair] [--deep]

  <ref>            the plugin as the machine file names it, e.g. airstack/pmg
  --unit <name>    the unit, when several units use the plugin
  --checks         run every plugin check (ok / warn / fail lines)
  --auto-repair    with --checks: repair what the plugin config allows
  --deep           with --checks: slower checks too (the daily report)`

export function pluginCmd(info: NodeInfo, args: string[], out: Output, manifestDir = DEFAULT_MANIFEST_DIR): number {
  const enabled = enabledPlugins(info, manifestDir)
  if (args.includes('--checks')) return runChecks(enabled, args, out, info)
  const pos: string[] = []
  let unitName = ''
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--unit') unitName = args[++i] ?? ''
    else pos.push(args[i])
  }
  const [ref, cmdName, ...rest] = pos
  if (!ref || ref === '--help' || ref === '-h' || ref === 'help') {
    listPlugins(enabled, out)
    out.info('')
    out.info(PLUGIN_USAGE)
    return ref ? EXIT.OK : EXIT.USAGE
  }

  const mod = nodeModule(ref)
  if (!ref.startsWith(BUILTIN_PREFIX)) {
    out.fail(`${ref}: fleet plugins have no node commands (only airstack/<name> plugins run here)`)
    return EXIT.USAGE
  }
  if (!mod?.commands || Object.keys(mod.commands).length === 0) {
    out.fail(`${ref}: this plugin has no node commands`)
    out.next('airstack machine plugin')
    return EXIT.USAGE
  }
  let matches = enabled.filter((e) => e.ref === ref)
  if (matches.length === 0) {
    out.fail(`${ref}: no unit on this machine uses it (AIRSTACK_PLUGINS in ${manifestDir}/<project>.env)`)
    out.next('add it to plugins: in the machine file, then airstack deploy <machine>')
    return EXIT.USAGE
  }
  if (unitName) {
    const u = findUnit(info, unitName)
    matches = matches.filter((e) => e.unit.name === u?.name)
    if (matches.length === 0) {
      out.fail(`${ref}: unit '${unitName}' does not use it`)
      return EXIT.USAGE
    }
  }
  if (matches.length > 1) {
    out.fail(`${ref}: used by several units (${matches.map((m) => m.unit.name).join(', ')}): add --unit <name>`)
    return EXIT.USAGE
  }
  const cmd = cmdName ? mod.commands[cmdName] : undefined
  if (!cmd) {
    if (cmdName && cmdName !== '--help' && cmdName !== '-h') out.fail(`${ref}: no command '${cmdName}'`)
    for (const [n, c] of Object.entries(mod.commands)) out.info(`  ${n.padEnd(12)} ${c.description}`)
    return cmdName === '--help' || cmdName === '-h' ? EXIT.OK : EXIT.USAGE
  }
  const m = matches[0]
  return cmd.run(rest, { info, unit: m.unit, manifest: m.manifest, out })
}

function listPlugins(enabled: EnabledPlugin[], out: Output): void {
  const shown = enabled.filter((e) => nodeModule(e.ref)?.commands)
  if (shown.length === 0) {
    out.info('no plugin on this machine has node commands')
    return
  }
  for (const e of shown) {
    out.info(`${e.ref} (${e.unit.name})`)
    for (const [n, c] of Object.entries(nodeModule(e.ref)?.commands ?? {})) out.info(`  ${n.padEnd(12)} ${c.description}`)
  }
}

function runChecks(enabled: EnabledPlugin[], args: string[], out: Output, info: NodeInfo): number {
  const opts = { autoRepair: args.includes('--auto-repair'), deep: args.includes('--deep') }
  for (const e of enabled) {
    const check = nodeModule(e.ref)?.check
    if (!check) continue
    try {
      check({ info, unit: e.unit, manifest: e.manifest, out }, opts)
    } catch (err) {
      out.fail(`${e.ref}: check crashed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  // End marker: host_alerter.sh treats output without it as "did not run" (a crash also exits 1).
  out.info('checks done')
  return out.code()
}
