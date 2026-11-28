/**
 * images.ts — container image references in fleet config.
 *
 * airstack pins no image versions: a pin in airstack code gets old, and an airstack update would
 * change what runs on a machine. The fleet config sets every image, so a fleet diff shows each
 * version change.
 *
 *   requireImage   a plugin's image key must be set (deploy and `fleet check` fail without it)
 *   isFloating     `:latest` or no tag: allowed, but deploy and `fleet check` warn
 *   newestTag      newest version tag on Docker Hub (for `airstack fleet images`)
 */

export interface ImageRef {
  /** Registry + repository, without tag or digest (eceasy/cli-proxy-api). */
  repository: string
  tag?: string
  digest?: string
}

/** Split "repo[:tag][@sha256:...]". A ':' in the registry host (host:5000/x) is not a tag. */
export function parseImage(image: string): ImageRef {
  let rest = image.trim()
  let digest: string | undefined
  const at = rest.indexOf('@')
  if (at >= 0) {
    digest = rest.slice(at + 1)
    rest = rest.slice(0, at)
  }
  const slash = rest.lastIndexOf('/')
  const colon = rest.lastIndexOf(':')
  if (colon > slash) return { repository: rest.slice(0, colon), tag: rest.slice(colon + 1), digest }
  return { repository: rest, digest }
}

/** A tag that can point at a different image tomorrow: no tag, or `latest`. A digest is never floating. */
export function isFloating(image: string): boolean {
  const r = parseImage(image)
  if (r.digest) return false
  return !r.tag || r.tag === 'latest'
}

/**
 * The image a plugin runs, from its config block. Throws (fails `fleet check` and deploy) when it
 * is not set. `where` names the config key, `example` is the repository the plugin expects.
 */
export function requireImage(plugin: string, where: string, value: unknown, example: string): string {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  throw new Error(
    `[${plugin}] ${where} is required: airstack pins no image versions. `
    + `Set it to ${example}:<version> (see the versions: airstack fleet images <machine>)`,
  )
}

/** The warning for a floating image (deploy and `fleet check`). */
export function floatingWarning(service: string, image: string): string {
  return `${service}: image ${image} has a floating tag, so a later deploy can run a different version. `
    + `Set a version tag (airstack fleet images <machine> shows the newest)`
}

// ── Newest version on the registry ──────────────────────────────────────────

const VERSION_TAG = /^v?\d+(\.\d+){0,3}$/

/** Numeric compare of version tags (v8.1.8, 2026.10.7). */
export function compareTags(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map(Number)
  const pb = b.replace(/^v/, '').split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

/** Newest plain version tag in a list (ignores latest, -rc, -alpine, ...). */
export function newestOf(tags: string[]): string | undefined {
  return tags.filter((t) => VERSION_TAG.test(t)).sort(compareTags).pop()
}

export type FetchJson = (url: string) => Promise<unknown>

const fetchJson: FetchJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

/**
 * Newest version tag of a Docker Hub repository; undefined for other registries or on error.
 * Reads the 100 most recently pushed tags.
 */
export async function newestTag(repository: string, get: FetchJson = fetchJson): Promise<string | undefined> {
  const parts = repository.split('/')
  if (parts.length > 1 && /[.:]/.test(parts[0]) && parts[0] !== 'docker.io') return undefined // not Docker Hub
  const repo = parts[0] === 'docker.io' ? parts.slice(1).join('/') : repository
  const path = repo.includes('/') ? repo : `library/${repo}`
  try {
    const d = (await get(`https://hub.docker.com/v2/repositories/${path}/tags?page_size=100&ordering=last_updated`)) as { results?: { name?: string }[] }
    return newestOf((d.results ?? []).map((r) => String(r.name ?? '')))
  } catch {
    return undefined
  }
}
