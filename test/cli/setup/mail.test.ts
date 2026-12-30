// deploy/setup/ubuntu/mail.sh with stub systemctl, ufw and ss: which commands it runs, and when it fails.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmpDir } from '../helpers'

const SCRIPT = join(__dirname, '../../../deploy/setup/ubuntu/mail.sh')

function run(o: { installed?: string; stuck?: boolean; ufw?: string; ss?: string } = {}) {
  const dir = makeTmpDir('mail')
  const log = join(dir, 'calls')
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }
  stub('systemctl', `case "$1" in
  cat) [ "$2" = "${o.installed ?? 'none'}.service" ] ;;
  is-active) ${o.stuck ? 'exit 0' : 'exit 3'} ;;
  *) echo "systemctl $*" >> "${log}" ;;
esac`)
  stub('ufw', `[ "$1" = status ] && { echo "Status: ${o.ufw ?? 'active'}"; exit 0; }; echo "ufw $1 $2 $3" >> "${log}"`)
  stub('ss', `echo "LISTEN 0 100 ${o.ss ?? '0.0.0.0:222'} 0.0.0.0:*"`)
  const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` } as any })
  return { code: r.status, out: r.stdout, err: r.stderr, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] }
}

const UFW = ['ufw deny in 25/tcp', 'ufw reject out 25/tcp']

describe('mail.sh', () => {
  it('stops and masks the installed mail server, then blocks port 25 both ways', () => {
    const r = run({ installed: 'postfix' })
    expect(r.calls).toEqual(['systemctl disable --now postfix.service', 'systemctl mask postfix.service', ...UFW])
    expect(r.code).toBe(0)
    expect(r.out).toContain('SETUP_MAIL_OK')
    expect(r.err).toBe('')
  })

  it('no mail server: only blocks port 25', () => {
    const r = run()
    expect(r.calls).toEqual(UFW)
    expect(r.out).toContain('no mail server installed')
    expect(r.out).toContain('SETUP_MAIL_OK')
  })

  it('fails when the mail server still runs', () => {
    const r = run({ installed: 'postfix', stuck: true })
    expect(r.code).toBe(1)
    expect(r.out).not.toContain('SETUP_MAIL_OK')
    expect(r.err).toContain('postfix still runs')
  })

  it('warns when UFW is off or another program listens on port 25', () => {
    expect(run({ ufw: 'inactive' }).err).toContain('UFW is not active')
    expect(run({ ss: '[::]:25' }).err).toContain('still listens on port 25')
    expect(run({ ss: '0.0.0.0:2525' }).err).toBe('')
  })
})
