// host_alerter.sh plugin-checks block: run it alone with a fake airstack binary.

import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTmpDir } from '../helpers'

const ALERTER = join(__dirname, '../../../cli/plugins/cron/deploy/host-status/host_alerter.sh')
const REPORT = join(__dirname, '../../../cli/plugins/cron/deploy/lib/report.sh')

describe('host_alerter.sh plugin checks', () => {
  let root: string
  beforeEach(() => {
    root = makeTmpDir('alerter-plugins')
    mkdirSync(join(root, 'bin'))
    const src = readFileSync(ALERTER, 'utf-8')
    writeFileSync(join(root, 'block.sh'), src.slice(src.indexOf('# >>> plugin-checks'), src.indexOf('# <<< plugin-checks')))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** Fake airstack: logs its args, prints OUT, exits CODE. */
  function fake(out: string, code = 0, done = true) {
    writeFileSync(join(root, 'out.txt'), out + (done ? 'checks done\n' : ''))
    writeFileSync(join(root, 'bin', 'airstack'), `#!/bin/bash\necho "$*" >> "${root}/calls.log"\ncat "${root}/out.txt"\nexit ${code}\n`)
    chmodSync(join(root, 'bin', 'airstack'), 0o755)
  }
  const calls = () => readFileSync(join(root, 'calls.log'), 'utf-8').trim().split('\n')

  function sh(body: string, env: Record<string, string> = {}): string {
    return execFileSync('bash', ['-c', `set -euo pipefail; source "${REPORT}"; source "${join(root, 'block.sh')}"; ${body}`], {
      env: { PATH: process.env.PATH ?? '', AIRSTACK_BIN: join(root, 'bin', 'airstack'), ...env },
      encoding: 'utf-8',
    })
  }
  const alerts = (env: Record<string, string> = {}) =>
    sh(`alerts=(); plugin_alerts; printf '%s\\n' \${alerts[@]+"\${alerts[@]}"}`, env).split('\n').filter(Boolean)

  const BROKEN = 'fail pmg (devuser): shims name a pmg that is gone (pmg 0.37.0; installed: pmg 0.38.0). npm, pip exit 127\n->   airstack machine plugin airstack/pmg repair\nok   pmg doctor (devuser): protected\n'

  it('15-minute run: --auto-repair; fail and warn lines become alerts, ok lines do not', () => {
    fake(BROKEN + 'warn pmg doctor (devuser): dependency-cooldown: off\n', 2)
    expect(alerts()).toEqual([
      '🔴 pmg (devuser): shims name a pmg that is gone (pmg 0.37.0; installed: pmg 0.38.0). npm, pip exit 127',
      '⚠️ pmg doctor (devuser): dependency-cooldown: off',
    ])
    expect(calls()).toEqual(['machine plugin --checks --auto-repair'])
  })

  it('a repair is no alert, but one line in the cron log', () => {
    fake('ok   pmg (devuser): repaired the shims with pmg setup install (6 shims use pmg 0.38.0)\n')
    const out = sh(`alerts=(); plugin_alerts; echo "n=\${#alerts[@]}"`)
    expect(out).toMatch(/plugin: pmg \(devuser\): repaired the shims/)
    expect(out).toMatch(/n=0$/m)
  })

  it('exit 1 with no end marker (a crash) is "failed to run", not silence', () => {
    fake('', 1, false)
    expect(alerts()).toEqual(['⚠️ Plugin checks failed to run (sudo airstack machine plugin --checks)'])
  })

  it('an airstack too old for machine plugin counts as off', () => {
    fake('fail unknown: machine plugin\n->   airstack machine --help\n', 3, false)
    expect(alerts()).toEqual([])
  })

  it('detail lines (5 spaces) go to the cron log, not to alerts', () => {
    fake('fail pmg (devuser): pmg setup install did not fix the shims. x\n     pmg (devuser): pmg setup install: boom\n', 2)
    const out = sh(`alerts=(); plugin_alerts; printf 'A|%s\\n' "\${alerts[@]}"`)
    expect(out).toMatch(/plugin: pmg \(devuser\): pmg setup install: boom/)
    expect(out).toMatch(/^A\|🔴 pmg \(devuser\): pmg setup install did not fix the shims\. x$/m)
  })

  it('PLUGIN_DEEP=false leaves out --deep in the report', () => {
    fake('')
    sh('plugin_report', { PLUGIN_DEEP: 'false' })
    expect(calls()).toEqual(['machine plugin --checks'])
  })

  it('a crash (exit > 2) is one steady alert; no binary or PLUGIN_CHECKS=false is silence', () => {
    fake('', 70)
    expect(alerts()).toEqual(['⚠️ Plugin checks failed to run (sudo airstack machine plugin --checks)'])
    expect(alerts({ AIRSTACK_BIN: join(root, 'nope') })).toEqual([])
    fake(BROKEN, 2)
    expect(alerts({ PLUGIN_CHECKS: 'false' })).toEqual([])
  })

  it('daily report: --deep; problems keep their fix line, passes join the summary', () => {
    fake(BROKEN, 2)
    const out = sh(`plugin_report; for i in "\${!rep_title[@]}"; do echo "P|\${rep_icon[$i]}|\${rep_title[$i]}|\${rep_detail[$i]}|\${rep_fix[$i]}"; done; printf 'S|%s\\n' "\${rep_pass[@]}"`)
    expect(out.split('\n').filter(Boolean)).toEqual([
      'P|❌|pmg (devuser)|shims name a pmg that is gone (pmg 0.37.0; installed: pmg 0.38.0). npm, pip exit 127|airstack machine plugin airstack/pmg repair',
      'S|pmg doctor (devuser)',
    ])
    expect(calls()).toEqual(['machine plugin --checks --deep'])
  })

  it('daily report: a fix line after an ok line attaches to nothing', () => {
    fake('ok   pmg (devuser): fine\n->   stray\n')
    const out = sh(`plugin_report; echo "n=\${#rep_title[@]}"`)
    expect(out.trim()).toBe('n=0')
  })
})
