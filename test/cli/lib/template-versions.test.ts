import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { TEMPLATE_VERSIONS } from '../../../cli/lib/template-versions'

const ROOT = join(import.meta.dirname, '../../..')

function filesUnder(path: string): string[] {
  if (statSync(path).isFile()) return [path]
  return readdirSync(path).flatMap((name) => filesUnder(join(path, name)))
}

// Config lines only (`image: …`, `version: …`): sample command output may show older versions.
const RULES: [name: string, pattern: RegExp, want: string][] = [
  ['cloudflared', /image: "?cloudflare\/cloudflared:([\w.-]+)/g, TEMPLATE_VERSIONS.cloudflared],
  ['cli-proxy-api', /image: "?eceasy\/cli-proxy-api:([\w.-]+)/g, TEMPLATE_VERSIONS.cliProxyApi],
  ['usage-server', /usageServer:(?: \{|\s*\n(?:[#/ ]*\w+:.*\n)*?[#/ ]*) *version: (\d[\w.-]*)/g, TEMPLATE_VERSIONS.usageServer],
]

describe('template versions', () => {
  const files = ['docs', 'examples', 'stacks', 'cli/plugins/cliproxyapi/index.ts'].flatMap((p) => filesUnder(join(ROOT, p)))

  it.each(RULES)('%s: examples and docs use the version in template-versions.ts', (_name, pattern, want) => {
    const found = files.flatMap((f) =>
      [...readFileSync(f, 'utf-8').matchAll(pattern)].map((m) => ({ file: relative(ROOT, f), version: m[1] })))
    expect(found.length).toBeGreaterThan(0)
    expect(found.filter((x) => x.version !== want)).toEqual([])
  })
})
