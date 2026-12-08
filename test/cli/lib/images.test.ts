// Image references: required in fleet config, floating tags warn, newest tag on Docker Hub.

import { describe, expect, it } from 'vitest'
import { compareTags, isFloating, newestOf, newestTag, parseImage, requireImage } from '../../../cli/lib/images'
import { checkImages } from '../../../cli/lib/fleet-lint/images'
import { parseRunning, rowNotes, runningCell } from '../../../cli/commands/fleet-images'
import type { Issue } from '../../../cli/lib/fleet'

describe('parseImage / isFloating', () => {
  it('splits repository, tag and digest; a registry port is not a tag', () => {
    expect(parseImage('eceasy/cli-proxy-api:v8.1.8')).toEqual({ repository: 'eceasy/cli-proxy-api', tag: 'v8.1.8', digest: undefined })
    expect(parseImage('reg.example:5000/app')).toEqual({ repository: 'reg.example:5000/app', digest: undefined })
    expect(parseImage('app@sha256:abc').digest).toBe('sha256:abc')
  })
  it('latest and no tag are floating; a version tag or a digest is not', () => {
    expect(isFloating('nginx')).toBe(true)
    expect(isFloating('nginx:latest')).toBe(true)
    expect(isFloating('nginx:1.27')).toBe(false)
    expect(isFloating('nginx@sha256:abc')).toBe(false)
  })
})

describe('requireImage', () => {
  it('returns a set value and fails without one, naming the key', () => {
    expect(requireImage('cloudflare', 'image', ' cloudflare/cloudflared:2026.10.7 ', 'cloudflare/cloudflared')).toBe('cloudflare/cloudflared:2026.10.7')
    expect(() => requireImage('cloudflare', 'image', undefined, 'cloudflare/cloudflared')).toThrow(/\[cloudflare\] image is required.*cloudflare\/cloudflared:<version>/)
    expect(() => requireImage('cloudflare', 'image', '', 'x')).toThrow(/required/)
  })
  it('the plugins fail without an image, and accept a floating one', async () => {
    const { register: cf } = await import('../../../cli/plugins/cloudflare/index')
    const { register: cp } = await import('../../../cli/plugins/cliproxyapi/index')
    expect(() => cf({ tunnelToken: 't' })).toThrow(/\[cloudflare\] image is required/)
    expect(() => cp({})).toThrow(/\[cliproxyapi\] image is required/)
    expect(() => cp({ image: 'eceasy/cli-proxy-api:latest', memory: '1G' })).not.toThrow()
    // memory has no default either (issue #15)
    expect(() => cp({ image: 'eceasy/cli-proxy-api:v8.1.8' })).toThrow(/\[cliproxyapi\] memory is required: .*memory: 1G/)
  })
})

describe('newest tag', () => {
  it('compares versions numerically and ignores non-version tags', () => {
    expect(compareTags('v8.1.10', 'v8.1.9')).toBeGreaterThan(0)
    expect(newestOf(['latest', 'v8.1.8', 'v8.1.10', 'v9.0.0-rc1', '2026.10.7-alpine'])).toBe('v8.1.10')
    expect(newestOf(['latest'])).toBeUndefined()
  })
  it('asks Docker Hub (library/ for official images); other registries give undefined', async () => {
    const urls: string[] = []
    const get = async (u: string) => { urls.push(u); return { results: [{ name: 'latest' }, { name: '1.27.1' }, { name: '1.27.3' }] } }
    expect(await newestTag('nginx', get)).toBe('1.27.3')
    expect(urls[0]).toContain('/repositories/library/nginx/tags')
    expect(await newestTag('ghcr.io/o/app', get)).toBeUndefined()
    expect(await newestTag('x/y', async () => { throw new Error('down') })).toBeUndefined()
  })
})

describe('fleet check: floating tags warn', () => {
  it('one warning per floating image, none for pinned or build-only services', () => {
    const issues: Issue[] = []
    checkImages({ services: { a: { image: 'nginx:latest' }, b: { image: 'nginx:1.27' }, c: { build: '.' }, d: { image: 'redis' } } }, 'plugins', 'm.yaml', issues)
    expect(issues.map((i) => [i.level, i.message.split(':')[0]])).toEqual([['warn', 'a'], ['warn', 'd']])
  })
})

describe('fleet images', () => {
  it('parses docker ps lines', () => {
    expect(parseRunning('airstack\tcloudflared\tcloudflare/cloudflared:2026.10.7\n\nbad line\n').get('airstack/cloudflared')).toBe('cloudflare/cloudflared:2026.10.7')
  })
  it('running column: same, none, ?, tag only for the same repository', () => {
    const base = { unit: 'u', service: 's', config: 'x/y:v1.0.0' }
    expect(runningCell({ ...base, running: 'x/y:v1.0.0' })).toBe('same')
    expect(runningCell({ ...base, running: 'x/y:v0.9.0' })).toBe('v0.9.0')
    expect(runningCell({ ...base, running: 'z/y:v1.0.0' })).toBe('z/y:v1.0.0')
    expect(runningCell({ ...base, running: '' })).toBe('none')
    expect(runningCell(base)).toBe('?')
  })
  it('notes: floating, pending change, newer version', () => {
    expect(rowNotes({ unit: 'u', service: 's', config: 'x/y:v1.0.0', running: 'x/y:v0.9.0', newest: 'v1.2.0' })).toEqual(['the next deploy changes it', 'newer: v1.2.0'])
    expect(rowNotes({ unit: 'u', service: 's', config: 'x/y:latest', running: 'x/y:latest', newest: 'v1.2.0' })).toEqual(['floating tag'])
    expect(rowNotes({ unit: 'u', service: 's', config: 'x/y:v1.2.0', running: 'x/y:v1.2.0', newest: 'v1.2.0' })).toEqual([])
  })
})
