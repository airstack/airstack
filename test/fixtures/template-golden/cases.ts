/**
 * Golden cases for the template renderer: every built-in template, rendered with a few contexts.
 * golden.json holds the output of Handlebars 4.7.8 (noEscape) for each case, recorded once before
 * Handlebars was removed. The renderer must match it byte for byte.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { register as backup } from '../../../cli/plugins/backup/index.js'
import { register as cron } from '../../../cli/plugins/cron/index.js'
import { FALLBACK_TEMPLATE } from '../../../cli/lib/report.js'

export const REPO = join(import.meta.dirname, '..', '..', '..')

/** Every .hbs file in the repo (not node_modules), by repo-relative path. */
export function hbsFiles(): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (n === 'node_modules' || n === '.git') continue
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else if (n.endsWith('.hbs')) out.push(relative(REPO, p))
    }
  }
  walk(REPO)
  return out.sort()
}

export function templateSources(): Record<string, string> {
  const src: Record<string, string> = {}
  for (const f of hbsFiles()) src[f] = readFileSync(join(REPO, f), 'utf8')
  src['inline:backup report'] = backup(null).report!.template
  src['inline:cron report'] = cron(null).report!.template
  src['inline:report fallback'] = FALLBACK_TEMPLATE
  return src
}

const row = (i: number) => ({ phase: `p${i}`, success: i % 2 === 0, warnings: i === 2 ? ['w'] : [], message: `m${i}`, fatal: i === 1, type: 'svc', name: `n${i}`, details: `d${i}` })

/** full: every path set; empty: nothing set; mixed: falsy and edge values. */
export const CONTEXTS: Record<string, unknown> = {
  full: {
    date: '2026-11-29', completedPhase: 'done',
    stack: {
      projectName: 'proj', installDir: '/home/app/proj', manifestDir: '/etc/m', dockerSubnet: '10.1.0.0/24',
      values: { port: 8080, tunnel: true, bind: '127.0.0.1', notExternal: true },
      cloudflared: { image: 'cf:1', hostNetwork: true, tunnelToken: 'tok', memory: '128M', cpus: '0.5', address: '10.1.0.100' },
    },
    host: { appUser: 'app', timezone: 'UTC', hostname: 'h1', sshUser: 'admin', ip: '192.0.2.1', sshPort: 22 },
    plugins: { cliproxyapi: { image: 'proxy:1', memory: '2G', usageServer: { port: 8318, version: '0.1.2', uid: 1000, gid: 1000, transcriptsDir: '/t', memory: '512M' } } },
    compose: { pluginServices: '  a:\n    image: x\n' },
    manifest: { entries: { A: '1', B: 'two words', C: '' }, shellEntries: { A: "'1'", B: "'two words'", C: "''" } },
    phaseStatus: [row(0), row(1), row(2)], errors: [row(1), row(2)], changes: [row(3)],
    dockerServices: [
      { name: 's1', containerName: 'c1', image: 'i1', healthy: true, status: 'up', statusChecked: true },
      { name: 's2', containerName: 'c2', image: 'i2', healthy: false, status: 'down', statusChecked: true },
      { name: 's3', containerName: 'c3', image: 'i3', healthy: false, status: '', statusChecked: false },
    ],
    emptyEnvVars: ['X', 'Y'],
    pluginReports: [{ title: 'T1', rendered: 'line1\n\nline2' }, { title: 'T2', rendered: '' }],
    secrets: [{ name: 'S', value: 'v' }],
    backup: { sets: [{ name: 'b1', sources: 2, retention: '7d' }], destination: '/backup' },
    cron: { entries: [{ name: 'c1', schedule: '* * * * *', user: 'root', timezone: 'UTC' }, { name: 'c2', schedule: '0 1 * * *', user: 'app', timezone: 'UTC' }] },
  },
  empty: {},
  mixed: {
    date: '', completedPhase: 0,
    stack: { projectName: 'p', installDir: '', values: { port: 0, tunnel: false, bind: '' }, cloudflared: { hostNetwork: false } },
    host: { appUser: null },
    plugins: { cliproxyapi: { usageServer: false, memory: '' } },
    compose: { pluginServices: '' },
    manifest: { entries: {} },
    phaseStatus: [], errors: [], changes: [], dockerServices: [], emptyEnvVars: [], pluginReports: [], secrets: [],
    backup: { sets: [] }, cron: { entries: [] },
  },
}
