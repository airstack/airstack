import { describe, it, expect } from 'vitest'
import {
  extractTunnelIdFromToken,
  checkSubdomainDepth,
  extractRootDomain,
} from '../../../cli/plugins/cloudflare/cf-tunnel'

/**
 * Tests for cf-tunnel helpers — token extraction, subdomain validation,
 * domain parsing, and Cloudflare Access detection.
 */

describe('cf-tunnel helpers', () => {
  describe('extractTunnelIdFromToken', () => {
    it('extracts tunnel ID from valid base64 JSON token', () => {
      const payload = { a: 'account-id', t: 'tunnel-id-123', s: 'secret' }
      const token = Buffer.from(JSON.stringify(payload)).toString('base64')
      expect(extractTunnelIdFromToken(token)).toBe('tunnel-id-123')
    })

    it('returns empty string for invalid token', () => {
      expect(extractTunnelIdFromToken('not-base64-json')).toBe('')
    })
  })

  describe('checkSubdomainDepth', () => {
    it('allows 2nd-level subdomain', () => {
      const result = checkSubdomainDepth('app.example.com')
      expect(result.ok).toBe(true)
      expect(result.message).toBeUndefined()
    })

    it('rejects 3rd-level subdomain', () => {
      const result = checkSubdomainDepth('app.dev.sub.example.com')
      expect(result.ok).toBe(false)
      expect(result.message).toBeDefined()
      expect(result.message).toContain('3rd-level subdomain')
    })

    it('allows bare domain', () => {
      const result = checkSubdomainDepth('example.com')
      expect(result.ok).toBe(true)
    })
  })

  describe('extractRootDomain', () => {
    it('extracts root from 2nd-level subdomain', () => {
      expect(extractRootDomain('app.example.com')).toBe('example.com')
    })

    it('extracts root from bare domain', () => {
      expect(extractRootDomain('example.com')).toBe('example.com')
    })

    it('extracts root from deep subdomain', () => {
      expect(extractRootDomain('a.b.c.example.com')).toBe('example.com')
    })
  })

})

/** Every required key of the cloudflare plugin, set to the template values. */
const CF = { image: 'cloudflare/cloudflared:2026.10.7', hostNetwork: false, memory: '128M', cpus: 0.5 }

describe('cloudflare plugin: no code defaults for settings that change the machine (issue #15)', () => {
  it('requires hostNetwork, memory and cpus, naming the key', async () => {
    const { register } = await import('../../../cli/plugins/cloudflare/index')
    expect(() => register(CF)).not.toThrow()
    for (const key of ['hostNetwork', 'memory', 'cpus'] as const) {
      const c: Record<string, unknown> = { ...CF }
      delete c[key]
      expect(() => register(c), key).toThrow(new RegExp(`\\[cloudflare\\] ${key} is required: .*airstack has no default`))
    }
    expect(() => register({ ...CF, hostNetwork: 'yes' })).toThrow(/hostNetwork must be true or false/)
    expect(() => register({ ...CF, memory: 'big' })).toThrow(/not a memory size/)
    expect(() => register({ ...CF, cpus: 0 })).toThrow(/not a CPU count/)
  })

  it('fails pre-stage on the bridge network when the subnet has no host 100', async () => {
    const { register } = await import('../../../cli/plugins/cloudflare/index')
    const ctx: any = { config: { stack: { projectName: 'airstack', cloudflared: { address: '' } } }, manifest: { entries: {} }, errors: [] }
    await register(CF).hooks!['pre-stage']!(ctx, {})
    expect(ctx.errors[0]).toMatchObject({ fatal: true, message: expect.stringMatching(/host 100/) })
    const hostNet: any = { config: { stack: { projectName: 'airstack', cloudflared: { address: '' } } }, manifest: { entries: {} }, errors: [] }
    await register({ ...CF, hostNetwork: true }).hooks!['pre-stage']!(hostNet, {})
    expect(hostNet.errors).toEqual([])
  })
})

describe('cloudflare access config', () => {
  it('defaults: required, refuse on deploy, alert on scan', async () => {
    const { parseAccessConfig } = await import('../../../cli/plugins/cloudflare/index')
    expect(parseAccessConfig(undefined)).toEqual({ required: true, exempt: [], onDeploy: 'refuse', onScan: 'alert' })
  })

  it('rejects unknown keys and bad values', async () => {
    const { parseAccessConfig } = await import('../../../cli/plugins/cloudflare/index')
    expect(() => parseAccessConfig({ requird: true })).toThrow(/access\.requird: unknown key/)
    expect(() => parseAccessConfig({ onScan: 'kill' })).toThrow(/onScan must be alert or stop/)
    expect(() => parseAccessConfig({ exempt: 'hooks.example.com' })).toThrow(/exempt must be a list/)
    expect(() => parseAccessConfig({ required: 'yes' })).toThrow(/required must be true or false/)
  })

  it('writes the settings into the machine manifest at pre-stage', async () => {
    const { register } = await import('../../../cli/plugins/cloudflare/index')
    const plugin = register({ ...CF, access: { exempt: ['hooks.example.com', 'app.example.com/webhook'], onScan: 'stop' } })
    const ctx: any = { config: { stack: { projectName: 'airstack', cloudflared: { address: '10.200.0.100' } } }, manifest: { entries: {} }, errors: [] }
    await plugin.hooks!['pre-stage']!(ctx, {})
    expect(ctx.manifest.entries).toEqual({
      CF_CONTAINER: 'airstack-cloudflared',
      CF_METRICS: '127.0.0.1:20241',
      CF_ACCESS_REQUIRED: 'true',
      CF_ACCESS_EXEMPT: 'hooks.example.com app.example.com/webhook',
      CF_ACCESS_ON_DEPLOY: 'refuse',
      CF_ACCESS_ON_SCAN: 'stop',
    })
  })
})
