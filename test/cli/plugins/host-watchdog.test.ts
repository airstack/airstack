// host_watchdog.sh (issue #21): fixture state files and a fake curl on PATH. Runs with /bin/sh.

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTmpDir } from '../helpers'
import { parseConfigForTest } from '../../../cli/plugins/cron/index'

const WATCHDOG = join(__dirname, '../../../cli/plugins/cron/crons/host_watchdog.sh')

describe('host_watchdog.sh', () => {
  let root: string
  const health = () => join(root, 'state', 'host-health')
  beforeEach(() => {
    root = makeTmpDir('watchdog')
    mkdirSync(health(), { recursive: true })
    mkdirSync(join(root, 'bin'))
    // Fake curl: logs its arguments; Telegram answers $CURL_ANSWER.
    writeFileSync(join(root, 'bin', 'curl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${root}/curl.log"\nprintf '%s' "\${CURL_ANSWER:-{\\"ok\\":true}}"\n`)
    chmodSync(join(root, 'bin', 'curl'), 0o755)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const ago = (file: string, seconds: number) => {
    const p = join(health(), file)
    writeFileSync(p, 'x')
    const t = Date.now() / 1000 - seconds
    utimesSync(p, t, t)
  }
  const fresh = () => { ago('health.json', 60); ago('report-sent-ok', 3600) }
  const curl = () => (existsSync(join(root, 'curl.log')) ? readFileSync(join(root, 'curl.log'), 'utf-8') : '')

  function run(env: Record<string, string> = {}) {
    const r = spawnSync('sh', [WATCHDOG], {
      env: {
        PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
        INSTALL_DIR: '/srv/airstack/machine', STATE_DIR: join(root, 'state'),
        TELEGRAM_BOT_TOKEN: 'TOKEN', TELEGRAM_CHAT_ID: '-100', REPORT_TITLE: 'web-1',
        ...env,
      },
      encoding: 'utf-8',
    })
    return { code: r.status, out: r.stdout + r.stderr }
  }

  it('fresh: no message, no state change', () => {
    fresh()
    expect(run().code).toBe(0)
    expect(curl()).toBe('')
    expect(existsSync(join(health(), 'watchdog-state'))).toBe(false)
  })

  it('stale health.json: one alert that names the file, its age and the alerter log; no repeat', () => {
    ago('health.json', 2 * 3600 + 300)
    ago('report-sent-ok', 3600)
    expect(run().code).toBe(0)
    const sent = curl()
    expect(sent).toContain('web-1: Watchdog alert')
    expect(sent).toContain(`${join(health(), 'health.json')} is 2 h 5 min old (limit 45 min)`)
    expect(sent).toContain('-> Look at /srv/airstack/machine/logs/host_alerter.log')
    expect(sent).not.toContain('daily report')
    // The next run with the same problem sends nothing.
    expect(run().code).toBe(0)
    expect(curl().match(/sendMessage/g)).toHaveLength(1)
  })

  it('stale daily report: alert names the report-sent-ok file', () => {
    ago('health.json', 60)
    ago('report-sent-ok', 30 * 3600)
    run()
    expect(curl()).toContain('The last daily report sent ok was 30 h 0 min ago (limit 26 h)')
  })

  it('recovered: one recovery message, then quiet', () => {
    ago('health.json', 3 * 3600)
    ago('report-sent-ok', 3600)
    run()
    fresh()
    expect(run().code).toBe(0)
    expect(curl()).toContain('web-1: Watchdog recovery')
    run()
    expect(curl().match(/sendMessage/g)).toHaveLength(2)
  })

  it('missing files count from the first watchdog run', () => {
    expect(run().code).toBe(0)
    expect(curl()).toBe('')
    const t = Math.floor(Date.now() / 1000) - 3600
    writeFileSync(join(health(), 'watchdog-since'), String(t))
    run()
    expect(curl()).toContain('health.json is missing (1 h 0 min since the first watchdog run)')
    expect(curl()).not.toContain('daily report')
  })

  it('no Telegram config: a warn log line, exit 1, no send, state unchanged', () => {
    ago('health.json', 3 * 3600)
    const r = run({ TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '' })
    expect(r.code).toBe(1)
    expect(r.out).toContain('warn: no TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID')
    expect(curl()).toBe('')
    expect(existsSync(join(health(), 'watchdog-state'))).toBe(false)
  })

  it('a failed send keeps the state, so the next run tries again', () => {
    ago('health.json', 3 * 3600)
    expect(run({ CURL_ANSWER: '{"ok":false}' }).code).toBe(2)
    expect(existsSync(join(health(), 'watchdog-state'))).toBe(false)
    run()
    expect(curl().match(/sendMessage/g)).toHaveLength(2)
  })

  it('0 turns a check off', () => {
    ago('health.json', 3 * 3600)
    run({ WATCHDOG_HEALTH_MAX_MIN: '0' })
    expect(curl()).toBe('')
  })

  it('HEARTBEAT_URL: a GET on each run', () => {
    fresh()
    run({ HEARTBEAT_URL: 'https://hc.example.com/ping/abc' })
    expect(curl()).toContain('https://hc.example.com/ping/abc')
  })
})

describe('cron heartbeatUrl', () => {
  it('goes to the host_watchdog env only', () => {
    const c = parseConfigForTest({ heartbeatUrl: 'https://hc.example.com/ping/abc', crons: { host_watchdog: { schedule: '*/30 * * * *' }, host_alerter: '*/15 * * * *' } })
    expect(c.crons.host_watchdog.vars.HEARTBEAT_URL).toBe('https://hc.example.com/ping/abc')
    expect(c.crons.host_alerter.vars.HEARTBEAT_URL).toBeUndefined()
  })
  it('needs the host_watchdog cron and one URL', () => {
    expect(() => parseConfigForTest({ heartbeatUrl: 'https://hc.example.com/x', crons: {} })).toThrow(/host_watchdog/)
    expect(() => parseConfigForTest({ heartbeatUrl: 'not a url', crons: { host_watchdog: '*/30 * * * *' } })).toThrow(/http/)
  })
})
