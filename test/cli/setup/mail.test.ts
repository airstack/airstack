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

// Ours go first: UFW stops at the first rule that matches.
const UFW = ['ufw delete deny in', 'ufw delete reject out', 'ufw prepend deny in', 'ufw prepend reject out']

/** The Mail block of verify.sh with the given "ufw status verbose" rules. */
function verifyMail(rules: string[], listen = '0.0.0.0:222') {
  const text = readFileSync(join(__dirname, '../../../deploy/setup/ubuntu/verify.sh'), 'utf8')
  const block = text.slice(text.indexOf('if [ "${MAIL:-}" = "off" ]'), text.indexOf('# ── Summary'))
  const r = spawnSync('bash', ['-euo', 'pipefail', '-c', `pass() { echo "PASS $1"; }; fail() { echo "FAIL $1"; }; warn() { echo "WARN $1"; }
systemctl() { return 3; }; ss() { echo "LISTEN 0 100 ${listen} 0.0.0.0:*"; }; ufw() { printf '%s\\n' "$RULES"; }
${block}`], { encoding: 'utf8', env: { PATH: process.env.PATH, MAIL: 'off', RULES: rules.join('\n') } as any })
  expect(r.stderr).toBe('')
  return r.stdout
}
const BLOCK = [
  '25/tcp                     DENY IN     Anywhere                   # airstack mail off',
  '25/tcp (v6)                DENY IN     Anywhere (v6)              # airstack mail off',
  '25/tcp                     REJECT OUT  Anywhere                   # airstack mail off',
  '25/tcp (v6)                REJECT OUT  Anywhere (v6)              # airstack mail off',
]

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

describe('verify.sh, Mail', () => {
  it('passes only when the block comes before every rule that allows port 25', () => {
    expect(verifyMail(['22/tcp ALLOW IN Anywhere', ...BLOCK, '25/tcp (Postfix) ALLOW IN Anywhere'])).toContain('PASS Port 25 blocked in and out')
    for (const r of ['25/tcp (Postfix)           ALLOW IN    Anywhere', '25 ALLOW IN Anywhere', '25,465,587/tcp ALLOW OUT Anywhere', '20:30/tcp ALLOW IN Anywhere', '25/tcp on tailscale0 ALLOW IN Anywhere', '25/tcp (v6) ALLOW IN Anywhere (v6)']) {
      expect(verifyMail([r, ...BLOCK]), r).toContain('FAIL A UFW rule that allows port 25 comes before the block')
    }
    for (const r of ['2525/tcp ALLOW IN Anywhere', '25/udp ALLOW IN Anywhere']) expect(verifyMail([r, ...BLOCK]), r).toContain('PASS Port 25')
  })

  it('fails without both rules; warns when only IPv4 is blocked or a program listens', () => {
    expect(verifyMail([])).toContain('FAIL Port 25 not blocked')
    expect(verifyMail(BLOCK.slice(0, 2))).toContain('FAIL Port 25 not blocked')
    expect(verifyMail([BLOCK[0], BLOCK[2]])).toContain('WARN Port 25 blocked for IPv4 only')
    expect(verifyMail(BLOCK, '0.0.0.0:25')).toContain('WARN A program listens on port 25')
  })
})
