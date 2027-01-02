// host_alerter.sh alert-send block: an alert is sent again until Telegram accepts it, and a failed write never stops it.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const ALERTER = join(__dirname, '../../../cli/plugins/cron/deploy/host-status/host_alerter.sh')
const src = readFileSync(ALERTER, 'utf-8')
const BLOCK = src.slice(src.indexOf('# >>> alert-send'), src.indexOf('# <<< alert-send'))

let dir: string
let state: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'alert-send-'))
  state = join(dir, 'host-health', 'alert-state')
  mkdirSync(join(dir, 'bin'))
  // curl stub: counts calls, then answers (or fails) as CURL_MODE says
  writeFileSync(join(dir, 'bin', 'curl'), `#!/bin/bash
cat >/dev/null
echo call >> "${dir}/calls"
case "$CURL_MODE" in ok) echo '{"ok":true}' ;; refused) echo '{"ok":false}' ;; *) exit 6 ;; esac
`)
  chmodSync(join(dir, 'bin', 'curl'), 0o755)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf-8').trim().split('\n').length : 0)
function run(body: string, mode = 'ok', file = state) {
  return spawnSync('bash', ['-c', `set -euo pipefail\n${BLOCK}\n${body}\necho done`], {
    encoding: 'utf-8',
    env: { PATH: `${dir}/bin:${process.env.PATH}`, CURL_MODE: mode, STATE_FILE: file, TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' },
  })
}

describe('host_alerter.sh alert-send', () => {
  it('sends once per state', () => {
    run('alert_on_change A text')
    run('alert_on_change A text')
    expect(calls()).toBe(1)
    expect(readFileSync(state, 'utf-8')).toBe('A\n')
  })

  it.each(['network', 'refused'])('a failed send (%s) keeps the old state, so the next run sends again', (mode) => {
    run('alert_on_change A text')
    const failed = run('alert_on_change B text', mode)
    expect(failed.stdout).toBe('done\n')
    expect(failed.stderr).toContain('send failed')
    expect(readFileSync(state, 'utf-8')).toBe('A\n')
    run('alert_on_change B text')
    expect(calls()).toBe(3)
    expect(readFileSync(state, 'utf-8')).toBe('B\n')
  })

  it('a state that cannot be written does not stop the alert', () => {
    writeFileSync(join(dir, 'blocked'), '') // a file where the folder must be
    const r = run('alert_on_change A text', 'ok', join(dir, 'blocked', 'alert-state'))
    expect(r.stdout).toBe('done\n')
    expect(r.stderr).toContain('cannot write')
    expect(calls()).toBe(1)
  })

  it('save_file: a failed write keeps the old file and leaves no .new file', () => {
    const f = join(dir, 'health.json')
    writeFileSync(f, 'old')
    const r = run(`printf() { return 1; }; save_file "${f}" new || echo failed`)
    expect(r.stdout).toBe('failed\ndone\n')
    expect(readFileSync(f, 'utf-8')).toBe('old')
    expect(existsSync(`${f}.new`)).toBe(false)
  })

  it('the script writes health.json only through save_file (a full disk must not end the run)', () => {
    expect(src).not.toMatch(/> "\$\{health_dir\}/)
    expect(src).not.toMatch(/> "\$STATE_FILE"/)
  })
})
