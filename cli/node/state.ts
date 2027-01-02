/**
 * state.ts (node) — small root-only state files of built-in plugins, in /var/lib/airstack/<plugin>.
 *
 * Not the unit's STATE_DIR: the deploy user owns that tree, and root must not follow a symlink there.
 * The dir is mode 700 and must be a real dir owned by root.
 */

import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

function safeDir(dir: string, create = false): boolean {
  if (create) {
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch { return false }
  }
  try {
    for (const d of [dirname(dir), dir]) {
      const s = lstatSync(d)
      if (!s.isDirectory() || s.uid !== 0 || (s.mode & 0o022) !== 0) return false
    }
    return true
  } catch {
    return false
  }
}

export function readState(dir: string, name: string): string | undefined {
  try { return safeDir(dir) ? readFileSync(join(dir, name), 'utf-8') : undefined } catch { return undefined }
}

/** undefined removes the file. Best effort: false when it could not be written (full disk); the old text then stays. */
export function writeState(dir: string, name: string, text: string | undefined): boolean {
  try {
    if (!safeDir(dir, true)) return false
    const f = join(dir, name)
    if (text === undefined) rmSync(f, { force: true })
    else {
      writeFileSync(`${f}.new`, text, { mode: 0o600 })
      renameSync(`${f}.new`, f)
    }
    return true
  } catch {
    try { rmSync(join(dir, `${name}.new`), { force: true }) } catch { /* nothing to remove */ }
    return false
  }
}
