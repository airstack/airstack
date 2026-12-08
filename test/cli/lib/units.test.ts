import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { loadFleet, loadMachine } from '../../../cli/lib/fleet'
import { buildUnits, MACHINE_UNIT, pluginKey, subnetHost } from '../../../cli/lib/units'
import { renderTemplate } from '../../../cli/lib/template/index'
import { readFileSync } from 'node:fs'

const FIXTURE = resolve(import.meta.dirname, '../../fixtures/fleet-basic')
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'airstack-units-'))
  cpSync(FIXTURE, root, { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const units = (only?: string) => {
  const fleet = loadFleet(root)
  return buildUnits(fleet, loadMachine(fleet, 'airstack-test1'), only)
}

describe('buildUnits', () => {
  it('machine unit first, then one unit per instance', () => {
    expect(units().map((u) => `${u.kind}:${u.name}`)).toEqual([
      `machine:${MACHINE_UNIT}`, 'stack:cliproxy', 'stack:devstack', 'stack:teststack', 'stack:wiki',
    ])
  })

  it('--stack keeps the machine unit plus that instance', () => {
    expect(units('devstack').map((u) => u.name)).toEqual([MACHINE_UNIT, 'devstack'])
  })

  it('machine unit: stack user, <root>/machine, machine plugins under legacy keys', () => {
    const m = units()[0]
    expect(m.config.host.appUser).toBe('stackroot')
    expect(m.config.stack.installDir).toBe('/home/deploy/machine')
    expect(m.config.stack.projectName).toBe('airstack')
    expect(Object.keys(m.config.plugins)).toEqual(['cron', 'tailscale'])
    expect(m.deployDir).toBe(join(root, '.airstack/deploy/airstack-test1/airstack'))
  })

  it('stack unit: own project, install dir, run user and values', () => {
    const dev = units().find((u) => u.name === 'devstack')!
    expect(dev.config.host.appUser).toBe('deployuser')
    expect(dev.config.stack).toMatchObject({
      installDir: '/home/deployuser/airstack/devstack', projectName: 'devstack', runUserKind: 'dev', port: 3001,
    })
    expect(dev.projectRoot).toBe(join(root, 'stacks/nodestack'))
    expect(dev.config.templates['docker-compose.yml']).toEqual({ src: 'compose.yaml.hbs' }) // compose.yaml dest aliased
    expect(dev.hasComposeTemplate).toBe(true)
  })

  it('stack crons default to the run user; host crons stay root (machine)', () => {
    const dev = units().find((u) => u.name === 'devstack')!
    expect((dev.config.plugins.cron as any).crons.backup).toEqual({ schedule: '3:00 AM', user: 'deployuser' })
    const m = units()[0]
    expect((m.config.plugins.cron as any).crons.host_alerter.user).toBeUndefined()
  })

  it('an instance without a compose template gets the default stack template', () => {
    const cp = units().find((u) => u.name === 'cliproxy')!
    expect(cp.hasComposeTemplate).toBe(false)
    expect(cp.config.templates['docker-compose.yml']).toEqual({ src: 'templates/compose.stack.yaml.hbs' })
    expect(cp.pluginRefs.map((r) => r.ref)).toEqual(['airstack/cliproxyapi'])
  })

  it('pluginKey strips the built-in prefix only', () => {
    expect(pluginKey('airstack/cron')).toBe('cron')
    expect(pluginKey('hello')).toBe('hello')
  })
})

describe('subnetHost (the cloudflared address on the shared network)', () => {
  it('is host n of the subnet, so it moves with host.dockerSubnet', () => {
    expect(subnetHost('10.200.0.0/24', 100)).toBe('10.200.0.100')
    expect(subnetHost('172.30.8.0/22', 100)).toBe('172.30.8.100')
    expect(subnetHost('10.200.0.5/24', 100)).toBe('10.200.0.100')
    expect(subnetHost('10.0.0.0/16', 300)).toBe('10.0.1.44')
  })
  it('is empty when the subnet is not IPv4 CIDR or too small', () => {
    expect(subnetHost('', 100)).toBe('')
    expect(subnetHost('fd00::/64', 100)).toBe('')
    expect(subnetHost('10.200.0.0/26', 100)).toBe('')
    expect(subnetHost('10.300.0.0/24', 100)).toBe('')
  })
})

describe('template values change nothing (issue #15)', () => {
  // examples/fleet writes every required key with the value airstack used as a default before.
  // Rendered with those values, the compose files must hold exactly the old values.
  const EXAMPLE = resolve(import.meta.dirname, '../../../examples/fleet')
  const CORE = resolve(import.meta.dirname, '../../..')
  const tpl = (rel: string) => readFileSync(join(CORE, rel), 'utf8')

  it('cloudflared: address 10.200.0.100, cpus 0.5, memory 128M', () => {
    const fleet = loadFleet(EXAMPLE)
    const unit = buildUnits(fleet, loadMachine(fleet, 'web-1')).find((u) => u.kind === 'machine')!
    const out = renderTemplate(tpl('cli/plugins/cloudflare/templates/cloudflared.docker-compose.yml.hbs'), unit.config)
    expect(out).toContain('ipv4_address: 10.200.0.100')
    expect(out).toContain('cpus: "0.5"')
    expect(out).toContain('memory: 128M')
    expect(out).not.toContain('network_mode: host')
  })

  it('cliproxy: memory 1G; usage-server port 18090, memory 512M (values from the docs and templates)', async () => {
    const { register } = await import('../../../cli/plugins/cliproxyapi/index')
    const { USAGE_SERVER_REPO, resolveUsageServer } = await import('../../../cli/plugins/cliproxyapi/usage-server')
    const plugins = { cliproxyapi: { image: 'eceasy/cli-proxy-api:v8.1.8', memory: '1G', usageServer: { version: '0.1.8', uid: 1002, gid: 1002, transcriptsDir: '/home/devuser/.claude/projects', repo: USAGE_SERVER_REPO, port: 18090, memory: '512M' } } }
    expect(() => register(plugins.cliproxyapi)).not.toThrow()
    expect(resolveUsageServer(plugins.cliproxyapi.usageServer)!.repo).toBe('https://github.com/simple10/cliproxyapi-usage-server.git')
    const ctx = { stack: { projectName: 'cliproxy', installDir: '/srv/airstack/stacks/cliproxy' }, host: { timezone: 'UTC' }, plugins }
    expect(renderTemplate(tpl('cli/plugins/cliproxyapi/templates/cliproxyapi.docker-compose.yml.hbs'), ctx)).toContain('          memory: 1G\n')
    const us = renderTemplate(tpl('cli/plugins/cliproxyapi/templates/usage-server.docker-compose.yml.hbs'), ctx)
    expect(us).toContain('USAGE_PORT=18090')
    expect(us).toContain('          memory: 512M')
  })
})
