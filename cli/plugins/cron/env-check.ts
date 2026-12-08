/**
 * env-check.ts — smoke test of a unit's cron env files (issue #21).
 *
 * Every cron wrapper sources crons/.env under `set -euo pipefail`, and every cron line with `env:`
 * sources crons/env.d/<cron>.env with /bin/sh. One bad value in such a file stops those crons
 * before they run, and nothing reports it. This check loads each file the same way cron does.
 *
 * Deploy runs it on the machine after the deploy (post-deploy). `airstack doctor` on a node runs
 * it for every unit. The output names only the file and the line: env.d files hold secrets, and
 * the shell error text can quote a value.
 *
 * Note: loading a file runs it, as cron does. A bad file can run a command (for example the
 * second word of an unquoted value). Cron runs the same file every few minutes. Each load has a
 * time limit, so a blocking command cannot hang the deploy.
 */

export interface EnvCheckResult {
  file: string
  ok: boolean
  /** Line of the first error, if the shell names one. */
  line?: string
  /** Loading the file did not end in time. */
  timeout?: boolean
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** Seconds one file may take to load. */
export const ENV_LOAD_TIMEOUT = 20

/**
 * awk: the line number from a shell error, and nothing else (the error text can quote a secret).
 *   bash: "/srv/x/crons/.env: line 2: export: `b:c': not a valid identifier"
 *   dash: "sh: 2: /srv/x/crons/env.d/a.env: part2: not found"  or  "sh: 1: export: b:c: bad variable name"
 */
export const ERR_LINE_AWK = `{ if (match($0, /^[^:]*: (line )?[0-9]+:/)) { s = substr($0, 1, RLENGTH); sub(/^[^:]*: (line )?/, "", s); sub(/:$/, "", s); print s; exit } }`

/**
 * A POSIX sh script. For each crons/.env and crons/env.d/*.env under installDir it prints
 * "OK|<file>|", "FAIL|<file>|<line>" or "TIMEOUT|<file>|". No output when the unit has no crons/
 * directory. Each load gets `timeout` seconds (coreutils timeout, when the machine has it).
 * `sh` is the shell that loads env.d files (tests pass /bin/dash).
 */
export function envCheckScript(installDir: string, timeout = ENV_LOAD_TIMEOUT, sh = 'sh'): string {
  return [
    `d=${q(`${installDir.replace(/\/+$/, '')}/crons`)}`,
    '[ -d "$d" ] || exit 0',
    `t=""; command -v timeout >/dev/null 2>&1 && t="timeout -k 2 ${Math.max(1, Math.floor(timeout))}"`,
    'for f in "$d/.env" "$d"/env.d/*.env; do',
    '  [ -f "$f" ] || continue',
    '  case "$f" in',
    `    */env.d/*) err=$($t ${q(sh)} -ec '. "$1"' sh "$f" 2>&1 >/dev/null </dev/null); rc=$? ;;`,
    `    *) err=$($t bash -euc 'set -o pipefail; source "$1"' bash "$f" 2>&1 >/dev/null </dev/null); rc=$? ;;`,
    '  esac',
    '  if [ "$rc" -eq 0 ]; then echo "OK|$f|"; continue; fi',
    '  if [ -n "$t" ] && { [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; }; then echo "TIMEOUT|$f|"; continue; fi',
    `  ln=$(printf '%s\\n' "$err" | awk ${q(ERR_LINE_AWK)})`,
    '  echo "FAIL|$f|$ln"',
    'done',
    'exit 0',
  ].join('\n')
}

/** Parse the output of envCheckScript. Lines in another form are ignored. */
export function parseEnvCheck(stdout: string): EnvCheckResult[] {
  const out: EnvCheckResult[] = []
  for (const raw of stdout.split('\n')) {
    const m = raw.match(/^(OK|FAIL|TIMEOUT)\|(.+)\|(\d*)$/)
    if (!m) continue
    out.push({ file: m[2], ok: m[1] === 'OK', ...(m[3] ? { line: m[3] } : {}), ...(m[1] === 'TIMEOUT' ? { timeout: true } : {}) })
  }
  return out
}

/** One fail line for a file that does not load. */
export function envCheckMessage(r: EnvCheckResult): string {
  const where = r.line ? `${r.file} line ${r.line}` : r.file
  const who = r.file.endsWith('/crons/.env') ? 'every cron wrapper of this unit' : 'this cron'
  if (r.timeout) return `${where}: loading this file did not end in ${ENV_LOAD_TIMEOUT} s, so ${who} can hang. A value may run a command: quote it, then deploy again.`
  return `${where}: the shell cannot load this file, so ${who} stops before it runs. Fix the value, then deploy again.`
}
