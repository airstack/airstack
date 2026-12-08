/**
 * doctor on a node: the marker, the airstack install, the config history, helper files, cron env
 * files, Docker.
 * Needs root for most checks (it re-runs itself through sudo like the machine verbs).
 *
 * --fix may: chmod 700 the history store, chmod 600 /etc/airstack/redact.json. Nothing else.
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, existsSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { versionLabel } from '../../lib/core.js'
import type { ModeInfo } from '../../lib/mode.js'
import { NODE_BIN, NODE_LIB } from '../../lib/release/node-install.js'
import { REDACT_PATH, SUDOERS_PATH } from '../../lib/node-setup.js'
import { loadNodeInfo, readUnitManaged } from '../../node/units.js'
import type { Output } from '../../lib/output.js'
import { envCheckMessage, envCheckScript, parseEnvCheck } from '../../plugins/cron/env-check.js'

/** Load each unit's crons/.env and crons/env.d/*.env the way cron does. Root only (env.d is mode 600). */
export function cronEnvLines(units: { name: string; dir: string }[], out: Output, asRoot = process.getuid?.() === 0): void {
  if (!asRoot) { out.info('cron env files: not tested (needs root)'); return }
  for (const u of units) {
    const r = spawnSync('sh', ['-c', envCheckScript(u.dir)], { encoding: 'utf-8', timeout: 60_000 })
    const res = parseEnvCheck(r.stdout ?? '')
    if (res.length === 0) continue
    const bad = res.filter((x) => !x.ok)
    for (const b of bad) out.fail(`${u.name}: ${envCheckMessage(b)}`)
    if (bad.length === 0) out.ok(`${u.name}: ${res.length} cron env file(s) load`)
  }
}

function rootOwned(p: string, maxMode: number): string | undefined {
  const st = statSync(p)
  if (st.uid !== 0) return `owned by uid ${st.uid}, not root`
  if ((st.mode & 0o777 & ~maxMode) !== 0) return `mode ${(st.mode & 0o777).toString(8)} (want at most ${maxMode.toString(8)})`
  return undefined
}

export function doctorNode(mode: ModeInfo, fix: boolean, out: Output): void {
  const m = mode.marker
  if (!m || m.problem) {
    out.fail(`marker ${m?.path ?? '/etc/airstack/machine.yaml'}: ${m?.problem ?? 'missing'}`)
    return
  }
  out.ok(`marker ${m.path} (machine ${m.machine ?? '?'})`)
  const info = loadNodeInfo()

  // airstack install
  if (!existsSync(NODE_BIN)) out.fail(`${NODE_BIN} is missing. On the controller, run: airstack deploy <machine> (or airstack fleet update <machine>)`)
  else {
    const target = readlinkSync(NODE_BIN)
    if (!target.startsWith(`${NODE_LIB}/versions/`)) out.warn(`${NODE_BIN} points outside ${NODE_LIB}/versions: ${target}`)
    else {
      const bad = rootOwned(join(target, '..', '..'), 0o755)
      if (bad) out.fail(`${target}: ${bad}`)
      else out.ok(`airstack ${versionLabel()} (${realpathSync(NODE_BIN) === realpathSync(process.execPath) ? 'active' : 'not the active build'})`)
    }
  }
  if (info.version && !versionLabel().startsWith(info.version.split(' ')[0])) {
    out.warn(`marker says airstack ${info.version}, but this is airstack ${versionLabel()}`)
  }

  // config history
  const store = join(info.root, '.stack')
  if (!existsSync(join(store, '.git'))) out.warn('no config history yet (the next deploy starts it)')
  else {
    const bad = rootOwned(store, 0o700)
    if (bad && fix) { chownSync(store, 0, 0); chmodSync(store, 0o700); out.ok(`fixed: root:root, mode 700 on ${store}`) }
    else if (bad) out.fail(`${store}: ${bad} (it holds live files with secrets)`)
    else out.ok(`config history ${store} (root only)`)
  }
  for (const u of info.units) {
    if (!readUnitManaged(u)) out.warn(`${u.name}: no managed file list yet (deploy once with this version)`)
  }

  // helper files
  if (!existsSync(REDACT_PATH)) out.warn(`${REDACT_PATH} is missing, so node output hides fewer secrets. The next deploy writes it.`)
  else {
    const bad = rootOwned(REDACT_PATH, 0o600)
    if (bad && fix) { chownSync(REDACT_PATH, 0, 0); chmodSync(REDACT_PATH, 0o600); out.ok(`fixed: root:root, mode 600 on ${REDACT_PATH}`) }
    else if (bad) out.fail(`${REDACT_PATH}: ${bad}`)
    else out.ok(`${REDACT_PATH} (root only)`)
  }
  if (!existsSync(SUDOERS_PATH)) out.info(`${SUDOERS_PATH} missing: only sudo users can run machine verbs`)

  // cron env files (issue #21): the same smoke test as deploy
  cronEnvLines(info.units, out)

  // docker
  const d = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf-8', timeout: 15_000 })
  if (d.status === 0) out.ok(`docker ${d.stdout.trim()}`)
  else out.fail('docker does not answer (docker info)')
}
