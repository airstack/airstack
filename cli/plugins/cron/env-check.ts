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
 * second word of an unquoted value). Cron runs the same file every few minutes.
 */

export interface EnvCheckResult {
  file: string
  ok: boolean
  /** Line of the first error, if the shell names one. */
  line?: string
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * A POSIX sh script. For each crons/.env and crons/env.d/*.env under installDir it prints
 * "OK|<file>|" or "FAIL|<file>|<line>". No output when the unit has no crons/ directory.
 */
export function envCheckScript(installDir: string): string {
  const awk = `{ i = index($0, f ": "); if (i) { s = substr($0, i + length(f) + 2); sub(/^line /, "", s); if (match(s, /^[0-9]+/)) { print substr(s, 1, RLENGTH); exit } } }`
  return [
    `d=${q(`${installDir.replace(/\/+$/, '')}/crons`)}`,
    '[ -d "$d" ] || exit 0',
    'for f in "$d/.env" "$d"/env.d/*.env; do',
    '  [ -f "$f" ] || continue',
    '  case "$f" in',
    `    */env.d/*) err=$(sh -ec '. "$1"' sh "$f" 2>&1 >/dev/null); rc=$? ;;`,
    `    *) err=$(bash -euc 'set -o pipefail; source "$1"' bash "$f" 2>&1 >/dev/null); rc=$? ;;`,
    '  esac',
    '  if [ "$rc" -eq 0 ]; then echo "OK|$f|"; continue; fi',
    `  ln=$(printf '%s\\n' "$err" | awk -v f="$f" ${q(awk)})`,
    '  echo "FAIL|$f|$ln"',
    'done',
    'exit 0',
  ].join('\n')
}

/** Parse the output of envCheckScript. Lines in another form are ignored. */
export function parseEnvCheck(stdout: string): EnvCheckResult[] {
  const out: EnvCheckResult[] = []
  for (const raw of stdout.split('\n')) {
    const m = raw.match(/^(OK|FAIL)\|(.+)\|(\d*)$/)
    if (!m) continue
    out.push({ file: m[2], ok: m[1] === 'OK', ...(m[3] ? { line: m[3] } : {}) })
  }
  return out
}

/** One fail line for a file that does not load. */
export function envCheckMessage(r: EnvCheckResult): string {
  const where = r.line ? `${r.file} line ${r.line}` : r.file
  const who = r.file.endsWith('/crons/.env') ? 'every cron wrapper of this unit' : 'this cron'
  return `${where}: the shell cannot load this file, so ${who} stops before it runs. Fix the value, then deploy again.`
}
