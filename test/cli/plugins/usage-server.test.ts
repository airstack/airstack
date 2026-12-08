import { describe, it, expect } from 'vitest'
import {
  compareVersions, maxVersion, newestDeployed, parseVersion, resolveUsageServer, shq,
} from '../../../cli/plugins/cliproxyapi/usage-server'

describe('usage-server versions', () => {
  it('parses and compares numerically', () => {
    expect(parseVersion('v1.2.3')).toEqual([1, 2, 3])
    expect(parseVersion('dev')).toBeNull()
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0)
    expect(compareVersions('0.1.0', '0.2.0')).toBeLessThan(0)
  })
  it('maxVersion ignores junk', () => {
    expect(maxVersion(['', 'dev', '0.1.0', 'v0.3.1', '0.2.9'])).toBe('0.3.1')
    expect(maxVersion(['', 'dev'])).toBeUndefined()
  })
  it('newestDeployed looks at every source', () => {
    const base = { runningImageVersion: '', localImageTags: [], pluginStatusVersion: '', markerVersion: '', soExists: false, imageForPinExists: false }
    expect(newestDeployed({ ...base, localImageTags: ['0.1.0', 'dev'], pluginStatusVersion: '0.2.0' })).toBe('0.2.0')
    expect(newestDeployed(base)).toBeUndefined()
  })
})

describe('resolveUsageServer', () => {
  it('is disabled without a block', () => {
    expect(resolveUsageServer(undefined)).toBeNull()
  })
  const full = { uid: 1002, gid: 1002, transcriptsDir: '/t', version: '0.1.2', repo: 'https://example.com/us.git', port: 18090, memory: '512M' }
  it('returns the block with every key set', () => {
    expect(resolveUsageServer({ ...full })).toEqual({ ...full })
  })
  it('requires repo, port and memory: no code defaults for settings that change the machine (issue #15)', () => {
    for (const key of ['repo', 'port', 'memory'] as const) {
      const raw: Record<string, unknown> = { ...full }
      delete raw[key]
      expect(() => resolveUsageServer(raw), key).toThrow(new RegExp(`usageServer\\.${key} is required: .*airstack has no default`))
    }
    expect(() => resolveUsageServer({ ...full, port: 70000 })).toThrow(/usageServer.port must be a whole number/)
    expect(() => resolveUsageServer({ ...full, memory: 'lots' })).toThrow(/not a memory size/)
  })
  it('requires a version (airstack pins none)', () => {
    expect(() => resolveUsageServer({ uid: 1, gid: 1, transcriptsDir: '/t' })).toThrow(/usageServer.version is required/)
  })
  it('requires uid, gid and transcriptsDir', () => {
    expect(() => resolveUsageServer({ gid: 1, transcriptsDir: '/t', version: '0.1.2' })).toThrow(/uid/)
    expect(() => resolveUsageServer({ uid: 1, gid: 1, version: '0.1.2' })).toThrow(/transcriptsDir/)
    expect(() => resolveUsageServer({ uid: 1, gid: 1, transcriptsDir: '/t', version: 'main' })).toThrow(/1\.2\.3/)
  })
})

describe('shq', () => {
  it('escapes single quotes', () => {
    expect(shq("a'b")).toBe(`'a'\\''b'`)
  })
})
