import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Output } from '../../../cli/lib/output'
import { enabledPlugins, nodeModule, parseManifest } from '../../../cli/node/plugins'
import type { NodeInfo } from '../../../cli/node/units'
import { pluginCmd } from '../../../cli/commands/machine/plugin'
import { pluginChecks } from '../../../cli/commands/machine/read'
import { machineUnit, makeRoot, stackUnit } from './helpers'

describe('parseManifest', () => {
  it('reads KEY=value lines; the value keeps spaces and = signs', () => {
    expect(parseManifest('# Generated\nAIRSTACK_PLUGINS=airstack/cron airstack/pmg\nX=a=b\n\nbad line\n')).toEqual({
      AIRSTACK_PLUGINS: 'airstack/cron airstack/pmg', X: 'a=b',
    })
  })
})

describe('airstack machine plugin', () => {
  let root: string
  let cleanup: () => void
  let manifests: string
  let info: NodeInfo
  beforeEach(() => {
    ;({ root, cleanup } = makeRoot())
    manifests = join(root, 'manifests')
    mkdirSync(manifests)
    info = { machine: 'box1', fleet: 'f', root, stackUser: 'stackroot', units: [machineUnit(root), stackUnit(root, 'web')] }
  })
  afterEach(() => cleanup())

  const manifest = (project: string, text: string) => writeFileSync(join(manifests, `${project}.env`), text)
  const run = (args: string[]) => {
    const lines: string[] = []
    const out = new Output((l) => lines.push(l))
    const code = pluginCmd(info, args, out, manifests)
    return { code, text: lines.join('\n') }
  }

  it('lists (unit, ref) pairs from the manifests in unit order', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=airstack/cron airstack/pmg\n')
    manifest('web', 'AIRSTACK_PLUGINS=hello airstack/cron\n')
    expect(enabledPlugins(info, manifests).map((e) => `${e.unit.name}:${e.ref}`)).toEqual([
      'machine:airstack/cron', 'machine:airstack/pmg', 'web:hello', 'web:airstack/cron',
    ])
  })

  it('only built-ins have node code; a bare name is a fleet plugin even when a built-in has that name', () => {
    expect(nodeModule('airstack/pmg')?.commands?.check).toBeDefined()
    expect(nodeModule('pmg')).toBeUndefined()
  })

  it('no args: lists plugins with node commands and exits 3', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=airstack/cron airstack/pmg\n')
    const r = run([])
    expect(r.code).toBe(3)
    expect(r.text).toMatch(/^airstack\/pmg \(machine\)$/m)
    expect(r.text).toMatch(/^ {2}check +/m)
    expect(r.text).not.toMatch(/airstack\/cron/)
  })

  it('a fleet plugin ref is refused', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=pmg\n')
    const r = run(['pmg', 'check'])
    expect(r.code).toBe(3)
    expect(r.text).toMatch(/^fail pmg: fleet plugins have no node commands/m)
  })

  it('a built-in that no unit uses is refused, with the next step', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=airstack/cron\n')
    const r = run(['airstack/pmg', 'check'])
    expect(r.code).toBe(3)
    expect(r.text).toMatch(/^fail airstack\/pmg: no unit on this machine uses it/m)
    expect(r.text).toMatch(/^-> /m)
  })

  it('a ref in several units needs --unit; --unit picks one', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=airstack/pmg\nPMG_USERS=nosuchuser-a1\n')
    manifest('web', 'AIRSTACK_PLUGINS=airstack/pmg\nPMG_USERS=nosuchuser-b2\n')
    const r = run(['airstack/pmg', 'check'])
    expect(r.code).toBe(3)
    expect(r.text).toMatch(/used by several units \(machine, web\): add --unit <name>/)
    const w = run(['airstack/pmg', 'check', '--unit', 'web'])
    expect(w.text).toMatch(/^fail pmg \(nosuchuser-b2\): no such user/m)
    expect(w.text).not.toMatch(/nosuchuser-a1/)
  })

  it('an unknown command lists the commands', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=airstack/pmg\n')
    const r = run(['airstack/pmg', 'frob'])
    expect(r.code).toBe(3)
    expect(r.text).toMatch(/no command 'frob'/)
    expect(r.text).toMatch(/^ {2}repair +/m)
  })

  it('--checks runs every plugin check and sums the exit code', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=airstack/cron airstack/pmg\nPMG_USERS=nosuchuser-c3\n')
    const r = run(['--checks'])
    expect(r.code).toBe(2)
    expect(r.text).toMatch(/^fail pmg \(nosuchuser-c3\): no such user/m)
    expect(r.text.split('\n').pop()).toBe('checks done')
  })

  it('machine check (no report cron): plugin problems with their fix; ok lines only with -v', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=airstack/pmg\nPMG_USERS=nosuchuser-d4\n')
    const lines: string[] = []
    const out = new Output((l) => lines.push(l))
    pluginChecks(info, false, out, manifests)
    expect(lines).toEqual(['fail pmg (nosuchuser-d4): no such user on this machine'])
    expect(out.code()).toBe(2)
  })

  it('--checks with no plugin checks prints nothing and exits 0', () => {
    manifest('airstack', 'AIRSTACK_PLUGINS=airstack/cron\n')
    expect(run(['--checks'])).toEqual({ code: 0, text: 'checks done' })
  })
})
