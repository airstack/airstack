/**
 * node.ts — the pmg plugin's node commands and check (airstack machine plugin airstack/pmg …).
 *
 * pmg writes one shim script per package manager into ~/.local/share/safedep/pmg/bin. Each shim
 * names the pmg binary by a fixed path (PMG_BIN='…'). When that path is a versioned Homebrew dir
 * (Caskroom/pmg/<version>/pmg), `brew upgrade` deletes it and every shim exits 127.
 *
 *   check   fast, no network: read PMG_BIN from each shim; is it there, and is it the installed pmg?
 *   doctor  `pmg setup doctor --json` as each user (it installs test packages: slow, uses network)
 *   repair  `pmg setup install` as each user whose shims are missing, broken or stale
 *
 * pmg always runs as the user, never as root, through the user's login shell (doctor checks PATH). The shims are read as the user too: root never opens
 * a file in a user's home. Settings come from the machine manifest only.
 */

import { spawnSync } from 'node:child_process'
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { EXIT } from '../../lib/output.js'
import type { NodeCheckOptions, NodeCommandContext, PluginNodeModule } from '../../types.js'

export const REF = 'airstack/pmg'
export const SHIM_SUBDIR = '.local/share/safedep/pmg/bin'
const REPAIR_CMD = `airstack machine plugin ${REF} repair`
/** After a failed auto repair, the 15-minute run waits this long before it tries again. */
export const RETRY_MS = 6 * 3600_000
const AUTO_FAILED = 'Auto repair failed; it tries again every 6 hours'

export interface RunResult { code: number; out: string; err: string }

/** One shim as the user sees it. */
export interface ShimInfo {
  name: string
  /** The PMG_BIN path, '' when the shim has no PMG_BIN line. */
  bin: string
  /** The user can run PMG_BIN. */
  exec: boolean
  /** PMG_BIN with every symlink resolved ('' when it does not run). */
  real: string
}

/** The system calls the commands make. Tests replace them. */
export interface PmgSys {
  passwd(user: string): { home: string; shell: string } | undefined
  /**
   * Run argv as the user (never as root), with a clean env. login: through the user's login shell
   * (-l -i -c), so pmg sees the PATH, aliases and tools the user sees (shims first, nvm, …).
   */
  runAs(user: string, pw: { home: string; shell: string }, argv: string[], timeoutMs: number, login?: boolean): RunResult
  /**
   * The user's shims, read AS THE USER (the files are the user's: root must not open them).
   * undefined: no shim directory.
   */
  scanShims(user: string, pw: { home: string; shell: string }, dir: string): ShimInfo[] | undefined
  /** For the configured bin (root-owned config): can it run, and where does it lead. */
  isExec(file: string): boolean
  realpath(file: string): string | undefined
  /** Small root-only state files (repair backoff) in STATE_DIR. */
  readState(name: string): string | undefined
  writeState(name: string, text: string | undefined): void
  now(): number
}

/**
 * Reads the shims as the user: regular files only (no FIFOs or devices), the first 8 KB of each.
 * One line per shim: name, PMG_BIN, 1 when the user can run it, PMG_BIN resolved. Exit 3: no dir.
 */
export const SCAN_SCRIPT = `cd "$1" 2>/dev/null || exit 3
for f in *; do
  case "$f" in .*) continue ;; esac
  [ -f "$f" ] || continue
  b=$(head -c 8192 "$f" | sed -n "s/^PMG_BIN='\\([^']*\\)'[[:space:]]*$/\\1/p" | head -n 1)
  x=0; r=
  if [ -n "$b" ] && [ -f "$b" ] && [ -x "$b" ]; then x=1; r=$(readlink -f "$b" 2>/dev/null || true); fi
  printf '%s\\t%s\\t%s\\t%s\\n' "$f" "$b" "$x" "$r"
done`

/** Throws when the scan itself failed (runuser error, missing home, timeout): never guess "no shims". */
export function parseScan(r: RunResult): ShimInfo[] | undefined {
  if (r.code === 3) return undefined
  if (r.code !== 0) throw new Error((r.err.trim().split('\n').pop() || `exit ${r.code}`).slice(0, 200))
  const out: ShimInfo[] = []
  for (const line of r.out.split('\n')) {
    if (!line) continue
    const [name, bin = '', exec = '0', real = ''] = line.split('\t')
    out.push({ name, bin, exec: exec === '1', real })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Root-only state (not the unit's STATE_DIR: the deploy user owns that tree, and root must not
 * follow a symlink there). /var/lib/airstack/pmg, mode 700, must be a real dir owned by root.
 */
export const STATE_DIR = '/var/lib/airstack/pmg'

function safeStateDir(create = false): boolean {
  if (create) {
    try { mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 }) } catch { return false }
  }
  try {
    for (const d of [dirname(STATE_DIR), STATE_DIR]) {
      const s = lstatSync(d)
      if (!s.isDirectory() || s.uid !== 0 || (s.mode & 0o022) !== 0) return false
    }
    return true
  } catch {
    return false
  }
}

const SAFE_ARG = /^[\w./+:=@-]+$/

/**
 * argv run by the user's login shell: `<shell> -l -i -c "exec 'a' 'b'"`. Plain single quotes mean
 * the same in sh, bash, zsh, ksh, fish and csh, because the arguments hold no quote or backslash
 * (the bin path is checked by the plugin config; the rest are fixed words). Unknown shells
 * (nologin, …) fall back to /bin/sh.
 */
export function loginArgv(shell: string, argv: string[]): string[] {
  for (const a of argv) if (!SAFE_ARG.test(a)) throw new Error(`unsafe argument for a login shell: ${a}`)
  const sh = /(^|\/)(bash|zsh|ksh|mksh|sh|dash|fish|tcsh|csh)$/.test(shell) ? shell : '/bin/sh'
  return [sh, '-l', '-i', '-c', `exec ${argv.map((a) => `'${a}'`).join(' ')}`]
}

export const realSys: PmgSys = {
  passwd(user) {
    const r = spawnSync('getent', ['passwd', user], { encoding: 'utf-8' })
    const f = (r.stdout ?? '').trim().split(':')
    return r.status === 0 && f.length >= 7 && f[5] ? { home: f[5], shell: f[6] || '/bin/sh' } : undefined
  },
  runAs(user, pw, argv, timeoutMs, login = false) {
    const env = [`HOME=${pw.home}`, `USER=${user}`, `LOGNAME=${user}`, `SHELL=${pw.shell}`, 'TERM=dumb', `PATH=${dirname(argv[0])}:/usr/local/bin:/usr/bin:/bin`]
    const cmd = login ? loginArgv(pw.shell, argv) : argv
    const r = spawnSync('runuser', ['-u', user, '--', 'env', '-i', ...env, ...cmd], {
      encoding: 'utf-8', timeout: timeoutMs, cwd: pw.home, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? (r.error ? String(r.error) : '') }
  },
  scanShims(user, pw, dir) {
    return parseScan(this.runAs(user, pw, ['/bin/sh', '-c', SCAN_SCRIPT, 'sh', dir], 20_000))
  },
  readState(name) {
    try { return safeStateDir() ? readFileSync(join(STATE_DIR, name), 'utf-8') : undefined } catch { return undefined }
  },
  writeState(name, text) {
    try {
      if (!safeStateDir(true)) return
      const f = join(STATE_DIR, name)
      if (text === undefined) rmSync(f, { force: true })
      else writeFileSync(f, text, { mode: 0o600 })
    } catch { /* best effort: a missing backoff file only means one more try */ }
  },
  now: () => Date.now(),
  isExec(file) {
    try { accessSync(file, constants.X_OK); return true } catch { return false }
  },
  realpath(file) {
    try { return realpathSync(file) } catch { return undefined }
  },
}

export interface Settings { users: string[]; repair: boolean; bin: string }

export function settings(manifest: Record<string, string>): Settings {
  return {
    users: (manifest.PMG_USERS ?? '').split(/\s+/).filter(Boolean),
    repair: manifest.PMG_REPAIR === 'true',
    bin: manifest.PMG_BIN || '/home/linuxbrew/.linuxbrew/bin/pmg',
  }
}

/** "…/Caskroom/pmg/0.38.0/pmg" or "…/Cellar/pmg/0.38.0/bin/pmg" -> "0.38.0". */
export function pmgVersion(path: string): string | undefined {
  return path.match(/\/pmg\/(\d[^/]*)\//)?.[1]
}

export type ShimKind = 'no-user' | 'no-pmg' | 'scan-error' | 'no-shims' | 'unknown-format' | 'broken' | 'stale' | 'ok'

export interface ShimState {
  kind: ShimKind
  /** "pmg (user)": the title of every line about this user. */
  title: string
  detail: string
  /** Problems a `pmg setup install` fixes. */
  repairable: boolean
  /** A reason that can change between runs: printed on an info line, never in the alert text. */
  why?: string
}

/** The state of one user's shims. Reads only. */
export function shimState(sys: PmgSys, user: string, bin: string): ShimState {
  const title = `pmg (${user})`
  const st = (kind: ShimKind, detail: string, repairable = false): ShimState => ({ kind, title, detail, repairable })
  const pw = sys.passwd(user)
  if (!pw) return st('no-user', 'no such user on this machine')
  const real = sys.isExec(bin) ? sys.realpath(bin) : undefined
  if (!real) return st('no-pmg', `pmg is not installed at ${bin} (install it with Homebrew, or set bin: in the plugin config)`)
  const dir = join(pw.home, SHIM_SUBDIR)
  let shims: ShimInfo[]
  try {
    shims = sys.scanShims(user, pw, dir) ?? []
  } catch (e) {
    // Steady text: the reason can change between runs, so it goes on an info line (cron log).
    return { ...st('scan-error', `could not read the shims as ${user}`), why: e instanceof Error ? e.message : String(e) }
  }
  if (shims.length === 0) return st('no-shims', `no shims in ${dir}: package managers run without pmg`, true)
  const unknown = shims.filter((s) => !s.bin).map((s) => s.name)
  if (unknown.length) return st('unknown-format', `shims without a PMG_BIN line: ${list(unknown)}. pmg changed its shim format; airstack cannot check them`)
  const want = pmgVersion(real) ?? real
  const gone = shims.filter((s) => !s.exec)
  if (gone.length) {
    const was = pmgVersion(gone[0].bin)
    return st('broken', `shims name a pmg that is gone (${was ? `pmg ${was}` : gone[0].bin}; installed: pmg ${want}). ${list(gone.map((s) => s.name))} exit 127`, true)
  }
  const other = shims.filter((s) => s.real !== real)
  if (other.length) return st('stale', `shims name ${other[0].bin}, not the installed pmg ${want} (${list(other.map((s) => s.name))})`, true)
  return st('ok', `${shims.length} shims use pmg ${want}`)
}

function list(names: string[]): string {
  return names.length <= 4 ? names.join(', ') : `${names.slice(0, 4).join(', ')} and ${names.length - 4} more`
}

function emit(ctx: NodeCommandContext, s: ShimState, fix = true): void {
  const line = `${s.title}: ${s.detail}`
  if (s.kind === 'ok') { ctx.out.ok(line); return }
  if (s.kind === 'unknown-format') ctx.out.warn(line)
  else ctx.out.fail(line)
  if (s.why) ctx.out.info(`     ${s.title}: ${s.why}`)
  if (fix && s.repairable) ctx.out.next(REPAIR_CMD)
}

/**
 * `pmg setup install` as the user, then check again. A failed repair returns the state after it,
 * unchanged: the alert text must stay the same between runs. pmg's own output goes on an info line.
 */
function repairUser(sys: PmgSys, ctx: NodeCommandContext, user: string, bin: string): { state: ShimState; fixed: boolean } {
  const pw = sys.passwd(user)
  const before = shimState(sys, user, bin)
  if (!pw || !before.repairable) return { state: before, fixed: false }
  const r = sys.runAs(user, pw, [bin, 'setup', 'install'], 120_000, true)
  const after = shimState(sys, user, bin)
  if (after.kind === 'ok') return { state: { ...after, detail: `repaired the shims with pmg setup install (${after.detail})` }, fixed: true }
  const why = (r.err || r.out).trim().split('\n').pop() || `exit ${r.code}`
  ctx.out.info(`     ${after.title}: pmg setup install: ${why}`)
  return { state: after, fixed: false }
}

// ── doctor ──────────────────────────────────────────────────────────────────

interface DoctorCheck { name?: string; status?: string; message?: string; fix?: string }
interface DoctorDoc { schema_version?: number; version?: string; health?: string; protected?: boolean; checks?: DoctorCheck[] }

export interface DoctorLine { level: 'ok' | 'warn' | 'fail'; text: string; fix?: string }

/** `pmg setup doctor --json` -> lines. The shim check is left out: `check` covers it. */
export function parseDoctor(user: string, json: string): DoctorLine[] {
  const title = `pmg doctor (${user})`
  let doc: DoctorDoc
  // A login shell's rc files can print text around the JSON. pmg prints it pretty: the object
  // starts with a line "{" and ends with the first line "}" after it (inner lines are indented).
  const m = json.match(/^\{[ \t]*$[\s\S]*?^\}[ \t]*$/m)
  const body = m ? m[0] : json.slice(Math.max(0, json.indexOf('{')), json.lastIndexOf('}') + 1)
  try { doc = JSON.parse(body) as DoctorDoc } catch { return [{ level: 'warn', text: `${title}: pmg setup doctor --json gave no JSON` }] }
  if (doc.schema_version !== 1) return [{ level: 'warn', text: `${title}: unknown doctor schema_version ${doc.schema_version ?? 'none'} (airstack reads 1)` }]
  const out: DoctorLine[] = []
  const checks = Array.isArray(doc.checks) ? doc.checks : []
  for (const c of checks) {
    if (c.name === 'shim-directory') continue
    const text = `${title}: ${c.name ?? 'check'}: ${c.message ?? c.status}`
    if (c.status === 'fail') out.push({ level: 'fail', text, fix: c.fix })
    else if (c.status === 'warn') out.push({ level: 'warn', text, fix: c.fix })
  }
  if (out.length === 0 && doc.protected === false) out.push({ level: 'warn', text: `${title}: health is ${doc.health ?? 'unknown'}, not protected` })
  if (out.length === 0) {
    const passed = checks.filter((c) => c.status === 'pass').length
    out.push({ level: 'ok', text: `${title}: ${doc.health ?? 'protected'}, ${passed} checks passed (pmg ${doc.version ?? '?'})` })
  }
  return out
}

function doctorUser(sys: PmgSys, ctx: NodeCommandContext, user: string, bin: string): void {
  const pw = sys.passwd(user)
  if (!pw) { ctx.out.fail(`pmg doctor (${user}): no such user on this machine`); return }
  if (!sys.isExec(bin)) { ctx.out.fail(`pmg doctor (${user}): pmg is not installed at ${bin}`); return }
  const r = sys.runAs(user, pw, [bin, 'setup', 'doctor', '--json'], 120_000, true)
  // doctor exits non-zero when a check fails; the JSON still tells which.
  for (const l of parseDoctor(user, r.out)) {
    if (l.level === 'ok') ctx.out.ok(l.text)
    else if (l.level === 'warn') ctx.out.warn(l.text)
    else ctx.out.fail(l.text)
    if (l.fix && l.level !== 'ok') ctx.out.next(`as ${user}: ${l.fix}`)
  }
}

// ── commands ────────────────────────────────────────────────────────────────

function pickUsers(ctx: NodeCommandContext, args: string[], s: Settings): string[] | undefined {
  const i = args.indexOf('--user')
  if (i === -1) return s.users
  const u = args[i + 1]
  if (!u || !s.users.includes(u)) {
    ctx.out.fail(`--user: '${u ?? ''}' is not in the plugin's users (${s.users.join(', ') || 'none'})`)
    return undefined
  }
  return [u]
}

function noUsers(ctx: NodeCommandContext): boolean {
  ctx.out.fail(`${REF}: no users in the machine manifest (PMG_USERS). Deploy the machine.`)
  return true
}

export function makeNode(sys: PmgSys = realSys): PluginNodeModule {
  return {
    commands: {
      check: {
        description: 'shims of each user point to the installed pmg (fast, reads only)',
        run(args, ctx) {
          const s = settings(ctx.manifest)
          if (s.users.length === 0 && noUsers(ctx)) return EXIT.FAIL
          const users = pickUsers(ctx, args, s)
          if (!users) return EXIT.USAGE
          for (const u of users) emit(ctx, shimState(sys, u, s.bin))
          return ctx.out.code()
        },
      },
      doctor: {
        description: 'pmg setup doctor --json as each user (slow: installs test packages)',
        run(args, ctx) {
          const s = settings(ctx.manifest)
          if (s.users.length === 0 && noUsers(ctx)) return EXIT.FAIL
          const users = pickUsers(ctx, args, s)
          if (!users) return EXIT.USAGE
          for (const u of users) doctorUser(sys, ctx, u, s.bin)
          return ctx.out.code()
        },
      },
      repair: {
        description: 'pmg setup install as each user whose shims are missing, broken or stale',
        run(args, ctx) {
          const s = settings(ctx.manifest)
          if (s.users.length === 0 && noUsers(ctx)) return EXIT.FAIL
          const users = pickUsers(ctx, args, s)
          if (!users) return EXIT.USAGE
          for (const u of users) {
            const before = shimState(sys, u, s.bin)
            if (before.kind === 'ok') { ctx.out.ok(`${before.title}: nothing to repair (${before.detail})`); continue }
            const r = repairUser(sys, ctx, u, s.bin)
            const tried = before.repairable && !r.fixed
            emit(ctx, tried ? { ...r.state, detail: `pmg setup install did not fix the shims. ${r.state.detail}` } : r.state, false)
          }
          return ctx.out.code()
        },
      },
    },
    check(ctx: NodeCommandContext, opts: NodeCheckOptions) {
      const s = settings(ctx.manifest)
      if (s.users.length === 0) { noUsers(ctx); return }
      for (const u of s.users) {
        let st = shimState(sys, u, s.bin)
        // Auto repair fixes shims that pmg set up before (broken or stale). It never sets pmg up
        // for a user who has no shims yet: that stays a manual `repair`. After a failed repair it
        // waits RETRY_MS before it tries again (the alert stays on meanwhile).
        // The text after a failed repair and during the wait is the same, so it alerts once.
        const failName = `repair-failed-${u}`
        if (opts.autoRepair && s.repair && (st.kind === 'broken' || st.kind === 'stale')) {
          const last = Number(sys.readState(failName)) || 0
          if (sys.now() - last >= RETRY_MS) {
            const r = repairUser(sys, ctx, u, s.bin)
            sys.writeState(failName, r.fixed ? undefined : String(sys.now()))
            st = r.fixed ? r.state : { ...r.state, detail: `${r.state.detail}. ${AUTO_FAILED}` }
          } else {
            st = { ...st, detail: `${st.detail}. ${AUTO_FAILED}` }
          }
        } else if (st.kind === 'ok' && opts.autoRepair) sys.writeState(failName, undefined)
        emit(ctx, st)
        if (opts.deep) doctorUser(sys, ctx, u, s.bin)
      }
    },
  }
}

export const node: PluginNodeModule = makeNode()
