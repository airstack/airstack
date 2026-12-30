/**
 * link.ts — parts of `airstack fleet link`: a dev user on one machine logs in as a dev user on another.
 *
 * The machine file of the target stays the source of truth: the link is one entry in
 * host.ssh.authorizedKeys (ssh-keys.ts). This file edits that YAML (comments stay), and holds the
 * script that runs on the source machine AS the dev user (never as root in a user-owned directory).
 */

import yaml from 'js-yaml'
import type { Machine } from '../fleet.js'
import type { RemoteExecutor } from '../../types.js'

export interface Endpoint { machine: string; user?: string }

/** "machine" or "machine:user". undefined = not valid. */
export function parseEndpoint(s: string): Endpoint | undefined {
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?::([a-z_][a-z0-9_-]{0,31}))?$/.exec(s)
  return m ? { machine: m[1], user: m[2] } : undefined
}

/** The dev user of an endpoint: the one named, else the only dev user of the machine. */
export function devUser(m: Machine, user?: string): { user: string } | { error: string } {
  const dev = m.host.users.dev
  if (user) return dev.includes(user) ? { user } : { error: `'${user}' is not in host.users.dev of ${m.name} (have: ${dev.join(', ') || 'none'})` }
  if (dev.length === 1) return { user: dev[0] }
  return { error: dev.length ? `${m.name} has more than one dev user. Name one: ${dev.map((d) => `${m.name}:${d}`).join(' or ')}` : `${m.name} has no dev user (host.users.dev)` }
}

// ── The machine file ─────────────────────────────────────────────────────────

/** Rights a link takes away. A shell stays: people and tools log in with it. */
export const LINK_OPTIONS = ['no-agent-forwarding', 'no-X11-forwarding']

const blob = (key: string) => key.trim().split(/\s+/)[1] ?? ''

type RawEntry = string | { key?: unknown; from?: unknown }

/** The entry of this user that already holds the key, from a parsed machine file. */
export function findEntry(text: string, user: string, key: string): { from: string[] } | undefined {
  const doc = yaml.load(text) as any
  const list = doc?.host?.ssh?.authorizedKeys?.[user]
  if (!Array.isArray(list)) return undefined
  const e = (list as RawEntry[]).find((x) => blob(String(typeof x === 'string' ? x : x?.key ?? '')) === blob(key))
  if (e === undefined) return undefined
  const from = typeof e === 'string' ? [] : e.from
  return { from: from === undefined || from === null ? [] : (Array.isArray(from) ? from : [from]).map(String) }
}

/** The YAML lines of one entry. */
export function entryLines(key: string, from: string, indent = 0): string[] {
  const p = ' '.repeat(indent)
  return [`${p}- key: ${key.trim()}`, `${p}  from: [${from}]`, `${p}  options: [${LINK_OPTIONS.join(', ')}]`]
}

interface Block { line: number; indent: number; end: number; value: string }

const indentOf = (l: string) => l.length - l.trimStart().length
const isContent = (l: string) => l.trim() !== '' && !l.trim().startsWith('#')

/** A `key:` line that is a direct child of the range, with the end of its last content line. */
function child(lines: string[], from: number, to: number, key: string): Block | undefined {
  const first = lines.slice(from, to).findIndex(isContent)
  if (first < 0) return undefined
  const indent = indentOf(lines[from + first])
  for (let i = from; i < to; i++) {
    if (!isContent(lines[i]) || indentOf(lines[i]) !== indent) continue
    const t = lines[i].trimStart()
    if (!t.startsWith(`${key}:`)) continue
    let end = i + 1
    for (let j = i + 1; j < to; j++) {
      if (!isContent(lines[j])) continue
      const deeper = indentOf(lines[j]) > indent || (indentOf(lines[j]) === indent && lines[j].trimStart().startsWith('- '))
      if (!deeper) break
      end = j + 1
    }
    return { line: i, indent, end, value: t.slice(key.length + 1).replace(/(^|\s)#.*$/, '').trim() }
  }
  return undefined
}

/**
 * Add one key entry to host.ssh.authorizedKeys.<user>, keeping comments and layout. The result is
 * parsed again and must equal the old config plus the entry; undefined = this layout cannot be
 * edited safely (the caller prints the lines to add by hand).
 */
export function addKeyEntry(text: string, user: string, key: string, from: string): string | undefined {
  const want = (yaml.load(text) ?? {}) as any
  if (!want?.host?.ssh) return undefined
  want.host.ssh.authorizedKeys ??= {}
  want.host.ssh.authorizedKeys[user] ??= []
  if (!Array.isArray(want.host.ssh.authorizedKeys[user])) return undefined
  want.host.ssh.authorizedKeys[user].push({ key: key.trim(), from: [from], options: [...LINK_OPTIONS] })

  const lines = text.split('\n')
  const host = child(lines, 0, lines.length, 'host')
  const ssh = host && child(lines, host.line + 1, host.end, 'ssh')
  if (!ssh || ssh.value) return undefined
  const keys = child(lines, ssh.line + 1, ssh.end, 'authorizedKeys')
  const own = keys && child(lines, keys.line + 1, keys.end, user)
  const emptied = (b: Block) => { lines[b.line] = lines[b.line].replace(/:\s*(\{\s*\}|\[\s*\])/, ':') }

  if (own) {
    if (own.value && own.value !== '[]') return undefined
    emptied(own)
    const item = lines.slice(own.line + 1, own.end).find((l) => l.trimStart().startsWith('- '))
    lines.splice(own.end, 0, ...entryLines(key, from, item ? indentOf(item) : own.indent + 2))
  } else if (keys) {
    if (keys.value && keys.value !== '{}') return undefined
    emptied(keys)
    const sib = lines.slice(keys.line + 1, keys.end).find(isContent)
    const ind = sib ? indentOf(sib) : keys.indent + 2
    lines.splice(keys.end, 0, `${' '.repeat(ind)}${user}:`, ...entryLines(key, from, ind + 2))
  } else {
    const sib = lines.slice(ssh.line + 1, ssh.end).find(isContent)
    if (!sib) return undefined
    const p = indentOf(sib)
    lines.splice(ssh.end, 0, `${' '.repeat(p)}authorizedKeys:`, `${' '.repeat(p + 2)}${user}:`, ...entryLines(key, from, p + 4))
  }
  const next = lines.join('\n')
  try {
    return JSON.stringify(sorted(yaml.load(next))) === JSON.stringify(sorted(want)) ? next : undefined
  } catch {
    return undefined
  }
}

/** Key order does not matter for the comparison. */
function sorted(v: any): any {
  if (Array.isArray(v)) return v.map(sorted)
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]))
  return v
}

// ── The source machine ───────────────────────────────────────────────────────

/**
 * Runs as the dev user (POSIX sh). Files, all in ~/.ssh/airstack/ (airstack owns this directory):
 *   <alias>_ed25519[.pub]   the key pair. The private key is made here and never leaves the machine.
 *   <alias>.conf            the ssh alias
 *   <alias>.known_hosts     the target's host key, read over the admin's connection
 * The user's own ~/.ssh/config gets one Include line at the top.
 */
export const SOURCE_SCRIPT = String.raw`set -eu
umask 077
d="$HOME/.ssh/airstack"; k="$d/$ALIAS"_ed25519
case "$STEP" in
  show) if [ -f "$k.pub" ]; then echo "PUB=$(cat "$k.pub")"; fi ;;
  key)
    mkdir -p "$d"
    [ -f "$k" ] || ssh-keygen -q -t ed25519 -N '' -C "$COMMENT" -f "$k"
    [ -f "$k.pub" ] || ssh-keygen -y -f "$k" > "$k.pub"
    echo "PUB=$(cat "$k.pub")" ;;
  alias)
    printf '%s %s\n' "$ALIAS" "$HOST_KEY" > "$d/$ALIAS.known_hosts"
    cat > "$d/$ALIAS.conf" <<EOF
# Written by: airstack fleet link. Do not edit: the next run replaces it.
Host $ALIAS
  HostName $ADDRESS
  Port $PORT
  User $TARGET_USER
  IdentityFile ~/.ssh/airstack/$ALIAS""_ed25519
  IdentitiesOnly yes
  HostKeyAlias $ALIAS
  HostKeyAlgorithms ssh-ed25519
  UserKnownHostsFile ~/.ssh/airstack/$ALIAS.known_hosts
  StrictHostKeyChecking yes
EOF
    c="$HOME/.ssh/config"; inc='Include ~/.ssh/airstack/*.conf'
    [ -f "$c" ] || : > "$c"
    if ! grep -qxF "$inc" "$c"; then
      t=$(mktemp "$d/config.XXXXXX")
      { printf '%s\n\n' "$inc"; cat "$c"; } > "$t"
      cat "$t" > "$c"; rm -f "$t"
      echo INCLUDED
    fi ;;
  test) ssh -o BatchMode=yes -o ConnectTimeout=10 "$ALIAS" 'echo "LOGIN=$(id -un)"' </dev/null ;;
esac
`.replace('$ALIAS""_ed25519', '${ALIAS}_ed25519')

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** Run one step of SOURCE_SCRIPT as the dev user. */
export async function runSource(remote: RemoteExecutor, user: string, env: Record<string, string>): Promise<{ ok: boolean; out: string; err: string }> {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${shq(v)}`).join(' ')
  const r = await remote.run(`sudo -n -H -u ${shq(user)} env ${vars} sh -s`, { stdin: SOURCE_SCRIPT })
  return { ok: r.exitCode === 0, out: r.stdout, err: r.stderr.trim() }
}

export const valueOf = (out: string, name: string): string =>
  out.split('\n').find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1).trim() ?? ''
