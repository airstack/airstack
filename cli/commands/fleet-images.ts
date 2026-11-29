/**
 * airstack fleet images [<machine>... | '<pattern>' | --all] [--offline]
 *
 * One row per container image: the image the fleet config sets, the image that runs on the machine
 * now, and the newest version tag on Docker Hub. Read-only.
 *   --offline   fleet config only (no SSH, no registry)
 *
 * The running image comes from `sudo docker ps` (compose labels). Stacks of a dev user run in that
 * user's rootless Docker, which this does not read: they show "?".
 */

import { loadMachine, selectTargets, type Fleet } from '../lib/fleet.js'
import { buildUnits, type DeployUnit } from '../lib/units.js'
import { renderCompose } from '../lib/fleet-lint/render.js'
import { isPlainObject } from '../lib/merge.js'
import { compareTags, isFloating, newestTag, parseImage } from '../lib/images.js'
import { createRemoteExecutor, sshConfigFromHost } from '../lib/ssh.js'
import { EXIT, type Output } from '../lib/output.js'

export interface ImageRow {
  unit: string
  service: string
  /** Image in the rendered compose (fleet config); '' when the service has none (build only). */
  config: string
  /** Built on the machine (build: or pull_policy: never): no registry lookup. */
  local?: boolean
  /** Image of the running container; undefined = not read, '' = no container. */
  running?: string
  newest?: string
}

/** Services and images of one unit, from its rendered compose. */
async function unitRows(fleet: Fleet, unit: DeployUnit): Promise<ImageRow[]> {
  const r = await renderCompose(fleet, unit)
  const services = r.doc && isPlainObject(r.doc.services) ? r.doc.services : {}
  return Object.entries(services).map(([service, svc]) => ({
    unit: unit.name,
    service,
    config: isPlainObject(svc) && typeof svc.image === 'string' ? svc.image : '',
    local: isPlainObject(svc) && (svc.build !== undefined || svc.pull_policy === 'never'),
  }))
}

/** "project<TAB>service<TAB>image" lines from docker ps → map "project/service" → image. */
export function parseRunning(text: string): Map<string, string> {
  const m = new Map<string, string>()
  for (const line of text.split('\n')) {
    const [project, service, image] = line.split('\t')
    if (project && service && image) m.set(`${project}/${service}`, image.trim())
  }
  return m
}

/** The running column: same, none, ?, the tag alone (same repository), or the whole image. */
export function runningCell(r: ImageRow): string {
  if (r.running === undefined) return '?'
  if (r.running === '') return 'none'
  if (r.running === r.config) return 'same'
  const run = parseImage(r.running)
  return run.repository === parseImage(r.config).repository && run.tag ? run.tag : r.running
}

/** Notes for one row (empty when all is well). */
export function rowNotes(r: ImageRow): string[] {
  const notes: string[] = []
  if (!r.config) return notes
  if (isFloating(r.config)) notes.push('floating tag')
  if (r.running && r.running !== r.config) notes.push('the next deploy changes it')
  const tag = parseImage(r.config).tag
  if (r.newest && tag && !isFloating(r.config) && /^v?\d/.test(tag) && compareTags(tag, r.newest) < 0) notes.push(`newer: ${r.newest}`)
  return notes
}

export async function fleetImages(fleet: Fleet, args: string[], out: Output): Promise<number> {
  const offline = args.includes('--offline')
  const targets = args.filter((a) => !a.startsWith('-'))
  const { selected, unmatched } = selectTargets(fleet.machines.map((m) => m.name), targets, args.includes('--all') || targets.length === 0)
  for (const u of unmatched) out.fail(`no machine matches '${u}'`)
  const newest = new Map<string, Promise<string | undefined>>()

  for (const name of selected) {
    const m = loadMachine(fleet, name)
    let units: DeployUnit[]
    try {
      units = buildUnits(fleet, m)
    } catch (e) {
      out.fail(`${name}: ${e instanceof Error ? e.message : String(e)}`)
      out.next(`airstack fleet check ${name}`)
      continue
    }
    const rows: ImageRow[] = []
    for (const u of units) rows.push(...(await unitRows(fleet, u)))

    if (!offline) {
      const remote = createRemoteExecutor(sshConfigFromHost(units[0].config.host))
      const ps = await remote.run(`sudo docker ps -a --format '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.Image}}'`)
      if (ps.exitCode === 0) {
        const running = parseRunning(ps.stdout)
        const projects = new Map(units.map((u) => [u.name, String(u.config.stack.projectName)]))
        for (const r of rows) r.running = running.get(`${projects.get(r.unit)}/${r.service}`) ?? ''
      } else {
        out.warn(`${name}: cannot read the running containers (${(ps.stderr || ps.stdout).trim().split('\n')[0] || `exit ${ps.exitCode}`})`)
      }
      for (const r of rows) {
        if (!r.config || r.local) continue
        const repo = parseImage(r.config).repository
        if (!newest.has(repo)) newest.set(repo, newestTag(repo))
        r.newest = await newest.get(repo)
      }
    }

    out.info(`${name}`)
    const w = (s: string, n: number) => s.padEnd(n)
    const cw = Math.max(12, ...rows.map((r) => r.config.length)) + 2
    const rw = Math.max(7, ...rows.map((r) => runningCell(r).length)) + 2
    const header = `  ${w('unit', 12)}${w('service', 18)}${w('fleet config', cw)}${offline ? '' : `${w('running', rw)}newest`}`
    out.info(header.trimEnd())
    for (const r of rows) {
      const line = `  ${w(r.unit, 12)}${w(r.service, 18)}${w(r.config || '(build)', cw)}${offline ? '' : `${w(runningCell(r), rw)}${r.newest ?? '-'}`}`
      out.info(line.trimEnd())
    }
    for (const r of rows) {
      const notes = rowNotes(r)
      if (notes.length) out.next(`${name} ${r.unit}/${r.service}: ${notes.join('; ')}`)
    }
  }
  return unmatched.length ? EXIT.FAIL : out.code()
}
