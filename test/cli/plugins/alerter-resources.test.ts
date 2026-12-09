// host_alerter.sh resource-alerts block: memory, swap and load alerts from given numbers.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const ALERTER = join(__dirname, '../../../cli/plugins/cron/deploy/host-status/host_alerter.sh')
const src = readFileSync(ALERTER, 'utf-8')
const BLOCK = src.slice(src.indexOf('# >>> resource-alerts'), src.indexOf('# <<< resource-alerts'))

function alerts(calls: string, env: Record<string, string> = {}): string[] {
  const out = execFileSync('bash', ['-c', `set -euo pipefail\n${BLOCK}\nalerts=(); ${calls}; printf '%s\\n' \${alerts[@]+"\${alerts[@]}"}`], {
    env: { PATH: process.env.PATH ?? '', MEMORY_THRESHOLD: '90', SWAP_ACTIVITY_MB: '0', LOAD_ALERTS: 'true', ...env },
    encoding: 'utf-8',
  })
  return out.split('\n').filter(Boolean)
}

describe('host_alerter.sh swap_rate', () => {
  const rate = (state: string, now: number, pin: number, pout: number, save = 1) => {
    const dir = mkdtempSync(join(tmpdir(), 'swap-rate-'))
    try {
      const f = join(dir, 'host-health', 'swap-counters')
      if (state) { mkdirSync(join(dir, 'host-health')); writeFileSync(f, state) }
      const out = execFileSync('bash', ['-c', `set -euo pipefail\n${BLOCK}\nswap_rate "${f}" ${now} ${pin} ${pout} 4 ${save}; echo "$SWAP_RATE_MB"; cat "${f}" 2>/dev/null || echo none`], { encoding: 'utf-8', env: { PATH: process.env.PATH ?? '' } })
      return out.trim().split('\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('MB per minute between runs (4 KB pages); saves the new counters', () => {
    // 15 minutes, 76800 pages in + 0 out = 300 MB -> 20 MB per minute
    expect(rate('1000 100 50', 1900, 76900, 50)).toEqual(['20', '1900 76900 50 20'])
  })

  it('counts seconds, not whole minutes (119 s is not 1 minute)', () => {
    // 119 s, 25600 pages = 100 MB -> 50 MB per minute (not 100)
    expect(rate('1000 0 0', 1119, 25600, 0)[0]).toBe('50')
  })

  it('less than 60 s after the saved run: the saved rate, and the state stays', () => {
    expect(rate('1000 100 50 33', 1030, 99999, 99999)).toEqual(['33', '1000 100 50 33'])
  })

  it('SAVE=0 (the daily report) reads but never writes', () => {
    expect(rate('1000 100 50', 1900, 76900, 50, 0)).toEqual(['20', '1000 100 50'])
    expect(rate('', 1900, 5, 5, 0)).toEqual(['-1', 'none'])
  })

  it('unknown (-1): first run, a reboot (counters went down), less than a minute, bad state', () => {
    expect(rate('', 1900, 5, 5)[0]).toBe('-1')
    expect(rate('1000 900 900', 1900, 5, 5)[0]).toBe('-1')
    expect(rate('garbage', 1900, 5, 5)[0]).toBe('-1')
  })
})

describe('host_alerter.sh resource alerts', () => {
  it('memory: alerts above the threshold, in 5% buckets (steady text)', () => {
    expect(alerts('memory_alert 90')).toEqual([])
    expect(alerts('memory_alert 91')).toEqual(['⚠️ Memory above 90% used (about 90-95%)'])
    expect(alerts('memory_alert 94')).toEqual(alerts('memory_alert 92'))
    expect(alerts('memory_alert 100')).toEqual(['⚠️ Memory above 90% used (about 100%)'])
  })

  it('swap: off by default; with SWAP_ACTIVITY_MB, alerts on activity above it with steady text; unknown = no alert', () => {
    expect(alerts('swap_alert 500')).toEqual([])
    const on = { SWAP_ACTIVITY_MB: '10' }
    expect(alerts('swap_alert 10', on)).toEqual([])
    expect(alerts('swap_alert 11', on)).toEqual(['⚠️ Swap busy: more than 10 MB per minute moved to or from swap. Memory is short'])
    expect(alerts('swap_alert 900', on)).toEqual(alerts('swap_alert 11', on))
    expect(alerts('swap_alert -1', on)).toEqual([])
  })

  it('load: alerts by default; LOAD_ALERTS=false turns it off', () => {
    expect(alerts('load_alert 9 9.12 8')).toEqual(['⚠️ Load average: 9.12 (CPUs: 8)'])
    expect(alerts('load_alert 3 3.00 8')).toEqual([])
    expect(alerts('load_alert 40 40.5 8', { LOAD_ALERTS: 'false' })).toEqual([])
  })
})
