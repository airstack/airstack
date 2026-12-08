// Cron env smoke test (issue #21): the shell script on fixture files, the deploy hook, and doctor.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTmpDir } from '../helpers'
import { envCheckScript, parseEnvCheck } from '../../../cli/plugins/cron/env-check'
import { register } from '../../../cli/plugins/cron/index'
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
