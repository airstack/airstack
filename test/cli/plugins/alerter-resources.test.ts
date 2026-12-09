// host_alerter.sh resource-alerts block: memory, swap and load alerts from given numbers.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const ALERTER = join(__dirname, '../../../cli/plugins/cron/deploy/host-status/host_alerter.sh')
const src = readFileSync(ALERTER, 'utf-8')
const BLOCK = src.slice(src.indexOf('# >>> resource-alerts'), src.indexOf('# <<< resource-alerts'))

function alerts(calls: string, env: Record<string, string> = {}): string[] {
  const out = execFileSync('bash', ['-c', `set -euo pipefail\n${BLOCK}\nalerts=(); ${calls}; printf '%s\\n' \${alerts[@]+"\${alerts[@]}"}`], {
    env: { PATH: process.env.PATH ?? '', MEMORY_THRESHOLD: '90', SWAP_THRESHOLD: '0', LOAD_ALERTS: 'true', ...env },
    encoding: 'utf-8',
  })
  return out.split('\n').filter(Boolean)
}

describe('host_alerter.sh resource alerts', () => {
  it('memory: alerts above the threshold, in 5% buckets (steady text)', () => {
    expect(alerts('memory_alert 90')).toEqual([])
    expect(alerts('memory_alert 91')).toEqual(['⚠️ Memory above 90% used (about 90-95%)'])
    expect(alerts('memory_alert 94')).toEqual(alerts('memory_alert 92'))
    expect(alerts('memory_alert 100')).toEqual(['⚠️ Memory above 90% used (about 100%)'])
  })

  it('swap: off by default; with SWAP_THRESHOLD, alerts above it in 10% buckets; no swap = no alert', () => {
    expect(alerts('swap_alert 80 8388604 8')).toEqual([])
    const on = { SWAP_THRESHOLD: '25' }
    expect(alerts('swap_alert 25 8388604 8', on)).toEqual([])
    expect(alerts('swap_alert 31 8388604 8', on)).toEqual(['⚠️ Swap above 25% used (about 30-40% of 8 GB): memory is short'])
    expect(alerts('swap_alert 38 8388604 8', on)).toEqual(alerts('swap_alert 31 8388604 8', on))
    expect(alerts('swap_alert 99 0 0', on)).toEqual([])
  })

  it('load: alerts by default; LOAD_ALERTS=false turns it off', () => {
    expect(alerts('load_alert 9 9.12 8')).toEqual(['⚠️ Load average: 9.12 (CPUs: 8)'])
    expect(alerts('load_alert 3 3.00 8')).toEqual([])
    expect(alerts('load_alert 40 40.5 8', { LOAD_ALERTS: 'false' })).toEqual([])
  })
})
