// Cron env smoke test (issue #21): the shell script on fixture files, the deploy hook, and doctor.

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTmpDir } from '../helpers'
import { ERR_LINE_AWK, envCheckScript, parseEnvCheck } from '../../../cli/plugins/cron/env-check'
import { configWarnings, parseConfigForTest, register } from '../../../cli/plugins/cron/index'
import { cronEnvLines } from '../../../cli/commands/doctor/node'
import { Output } from '../../../cli/lib/output'
import type { DeployContext } from '../../../cli/types'

describe('cron env smoke test', () => {
  let root: string
  beforeEach(() => {
    root = makeTmpDir('envcheck')
    mkdirSync(join(root, 'crons', 'env.d'), { recursive: true })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const check = (dir = root) => parseEnvCheck(spawnSync('sh', ['-c', envCheckScript(dir)], { encoding: 'utf-8' }).stdout)

  it('good files load', () => {
    writeFileSync(join(root, 'crons', '.env'), "export INSTALL_DIR=/srv/airstack/machine\nexport ACCESS_ROLES='admin dev:ro'\n")
    writeFileSync(join(root, 'crons', 'env.d', 'airstack_host_alerter.env'), "TELEGRAM_CHAT_ID='-100'\n")
    const r = check()
    expect(r).toHaveLength(2)
    expect(r.every((x) => x.ok)).toBe(true)
  })

  it('an unquoted value with a space in crons/.env fails and names the line', () => {
    writeFileSync(join(root, 'crons', '.env'), 'export INSTALL_DIR=/srv/airstack/machine\nexport ACCESS_ROLES=admin dev:ro\n')
    expect(check()).toEqual([{ file: join(root, 'crons', '.env'), ok: false, line: '2' }])
  })

  it('a bad env.d file fails, and the output holds no value', () => {
    writeFileSync(join(root, 'crons', 'env.d', 'airstack_host_alerter.env'), "A='ok'\nTELEGRAM_BOT_TOKEN=secret part2\n")
    const out = spawnSync('sh', ['-c', envCheckScript(root)], { encoding: 'utf-8' }).stdout
    expect(out).not.toContain('secret')
    expect(out).not.toContain('part2')
    expect(parseEnvCheck(out)).toEqual([{ file: join(root, 'crons', 'env.d', 'airstack_host_alerter.env'), ok: false, line: '2' }])
  })

  // Ubuntu's sh is dash: "sh: 2: <file>: part2: not found" (line before the file name).
  it.skipIf(!existsSync('/bin/dash'))('a bad env.d file under dash names the line', () => {
    const f = join(root, 'crons', 'env.d', 'airstack_host_alerter.env')
    writeFileSync(f, "A='ok'\nTELEGRAM_BOT_TOKEN=secret part2\n")
    const out = spawnSync('sh', ['-c', envCheckScript(root, 20, '/bin/dash')], { encoding: 'utf-8' }).stdout
    expect(out).not.toContain('secret')
    expect(parseEnvCheck(out)).toEqual([{ file: f, ok: false, line: '2' }])
  })

  it('error line parser: bash and dash formats (fixtures)', () => {
    const line = (err: string) => spawnSync('awk', [ERR_LINE_AWK], { input: err, encoding: 'utf-8' }).stdout.trim()
    expect(line("/srv/airstack/machine/crons/.env: line 12: export: `dev:ro': not a valid identifier\n")).toBe('12')
    expect(line('sh: 2: /srv/airstack/machine/crons/env.d/a.env: part2: not found\n')).toBe('2')
    expect(line('sh: 1: export: b:c: bad variable name\n')).toBe('1')
    expect(line('sh: 7: /srv/x/crons/env.d/a.env: Syntax error: Unterminated quoted string\n')).toBe('7')
    expect(line('something else\n')).toBe('')
  })

  it.skipIf(spawnSync('sh', ['-c', 'command -v timeout']).status !== 0)('a file that blocks is a TIMEOUT line, not a hang', () => {
    const f = join(root, 'crons', 'env.d', 'airstack_x.env')
    writeFileSync(f, 'A=1 sleep 30\n')
    const t0 = Date.now()
    const out = spawnSync('sh', ['-c', envCheckScript(root, 1)], { encoding: 'utf-8' }).stdout
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(parseEnvCheck(out)).toEqual([{ file: f, ok: false, timeout: true }])
  })

  it('no crons/ directory: no output', () => {
    expect(check(join(root, 'nothing'))).toEqual([])
  })

  it('deploy: a bad file is a fatal post-deploy error naming file and line', async () => {
    writeFileSync(join(root, 'crons', '.env'), 'export ACCESS_ROLES=admin dev:ro\n')
    const errors: DeployContext['errors'] = []
    const cmds: string[] = []
    const ctx = {
      config: { stack: { installDir: root, projectName: 'airstack' } },
      errors,
      remote: {
        async run(c: string) {
          cmds.push(c)
          const r = spawnSync('sh', ['-c', c.replace(/^sudo /, '')], { encoding: 'utf-8' })
          return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status ?? 1 }
        },
        async rsync() { return { exitCode: 0 } },
      },
    } as unknown as DeployContext
    const raw = { crons: { backup: '3:00 AM' } }
    await register(raw).hooks!['post-deploy']!(ctx, raw)
    expect(cmds[0]).toMatch(/^sudo sh -c /)
    expect(errors).toHaveLength(1)
    expect(errors[0].fatal).toBe(true)
    expect(errors[0].message).toContain(`${join(root, 'crons', '.env')} line 1: the shell cannot load this file`)
  })

  it('doctor: fail line per bad file, ok line per good unit, skip when not root', () => {
    writeFileSync(join(root, 'crons', '.env'), 'export A=1 b:c\n')
    const good = makeTmpDir('envcheck-good')
    mkdirSync(join(good, 'crons'))
    writeFileSync(join(good, 'crons', '.env'), 'export A=1\n')
    const out = new Output(() => {})
    cronEnvLines([{ name: 'machine', dir: root }, { name: 'web', dir: good }], out, true)
    expect(out.lines[0]).toMatch(/^fail machine: .*crons\/\.env line 1: /)
    expect(out.lines[1]).toBe('ok   web: 1 cron env file(s) load')
    const skip = new Output(() => {})
    cronEnvLines([{ name: 'machine', dir: root }], skip, false)
    expect(skip.lines).toEqual(['cron env files: not tested (needs root)'])
    rmSync(good, { recursive: true, force: true })
  })
})

describe('cron config warnings', () => {
  it('host_watchdog without a report cron: warn and name the key', () => {
    const w = configWarnings(parseConfigForTest({ crons: { host_watchdog: '*/30 * * * *' } }))
    expect(w).toHaveLength(1)
    expect(w[0]).toContain('crons.host_watchdog.env.WATCHDOG_REPORT_MAX_HOURS')
  })
  it('no warning with a report cron, or with the check off', () => {
    expect(configWarnings(parseConfigForTest({ crons: { host_watchdog: '*/30 * * * *', host_alerter_report: { schedule: '9:30 AM', script: 'host_alerter.sh --report' } } }))).toEqual([])
    expect(configWarnings(parseConfigForTest({ crons: { host_watchdog: { schedule: '*/30 * * * *', env: { WATCHDOG_REPORT_MAX_HOURS: 0 } } } }))).toEqual([])
  })
})
