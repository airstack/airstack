// host_security.sh --logins: console login, su, SSH admin password, privileged accounts.
// The manifest comes from accessManifest() (the same code deploy uses), the machine from fixtures.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmpDir } from '../helpers'
import { accessManifest, type AccessConfig } from '../../../cli/lib/fleet/access'

const SCRIPT = join(import.meta.dirname, '../../../cli/plugins/cron/deploy/host-status/host_security.sh')

const MACHINE: Record<string, string> = {
  passwd: [
    'root:x:0:0:root:/root:/bin/bash',
    'cibroker-runner:x:997:981::/nonexistent:/usr/sbin/nologin',
    'cibroker-admin:x:999:982::/var/lib/ci-broker/admin:/usr/sbin/nologin',
    'ubuntu:x:1000:1000::/home/ubuntu:/bin/bash',
    'adminroot:x:1001:1001::/home/adminroot:/bin/bash',
    'deployuser:x:1002:1002::/home/deployuser:/bin/bash',
    'stackroot:x:1003:1003::/var/lib/stackroot:/usr/sbin/nologin',
    'kvmroot:x:1004:1004::/home/kvmroot:/bin/bash',
  ].join('\n') + '\n',
  group: 'sudo:x:27:\ndocker:x:986:stackroot\nairstack-admin:x:980:deployuser\n',
  sudoers: [
    'Defaults env_reset',
    'root ALL=(ALL:ALL) ALL',
    '%sudo ALL=(ALL:ALL) ALL',
    '@includedir /etc/sudoers.d',
    'adminroot ALL=(ALL) NOPASSWD:ALL',
    '%airstack-admin ALL=(root) NOPASSWD: /usr/local/bin/airstack machine *, /usr/local/bin/airstack doctor, /usr/local/bin/airstack doctor *',
    'deployuser ALL=(root) NOPASSWD: /usr/local/sbin/ci-broker-runnerctl',
    'kvmroot ALL=(ALL) ALL',
  ].join('\n') + '\n',
  keys_users: 'adminroot\n',
  'passwd_S.kvmroot': 'kvmroot P 2026-11-29 0 99999 7 -1\n',
  'passwd_S.adminroot': 'adminroot L 2026-07-18 0 99999 7 -1\n',
  access_conf: '# >>> airstack console login (airstack fleet access)\n-:kvmroot:ALL EXCEPT tty1 ttyS0\n# <<< airstack console login\n',
  pam_login: 'auth optional pam_faildelay.so\naccount    required   pam_access.so\n',
  pam_su: 'auth       sufficient pam_rootok.so\nauth       required   pam_wheel.so group=sudo  # airstack: su wheel\n',
  sshd_T: 'port 222\nallowusers adminroot\ndenyusers kvmroot\n',
}

const ACCESS: AccessConfig = {
  console: { kind: 'managed', user: 'kvmroot', passwordSecret: 'KVMROOT_PASSWORD', sudo: 'password', loginFrom: ['tty1', 'ttyS0'], ssh: false, verified: '2026-11-29' },
  su: 'wheel',
  sshPassword: 'locked',
  accounts: {
    'cibroker-admin': { origin: 'ci-broker', system: true, docker: 'systemd', sudo: 'none' },
    'cibroker-runner': { origin: 'ci-broker', system: true, docker: 'none', sudo: 'none' },
    deployuser: { origin: '', system: false, docker: 'none', sudo: ['/usr/local/sbin/ci-broker-runnerctl'] },
  },
}
const host = (access: AccessConfig) => ({
  ssh: { user: 'adminroot' },
  users: { sudo: 'adminroot', stack: 'stackroot', dev: ['deployuser'], admins: ['deployuser'] },
  access,
})

describe('host_security.sh --logins', () => {
  let root = ''
  let fix = ''
  let man = ''
  beforeEach(() => {
    root = makeTmpDir('logins')
    fix = join(root, 'fix'); man = join(root, 'stacks')
    mkdirSync(fix); mkdirSync(man); mkdirSync(join(fix, 'units'))
    for (const [k, v] of Object.entries(MACHINE)) writeFileSync(join(fix, k), v)
    writeFileSync(join(fix, 'units', 'ci-brokerd.service'), '[Service]\nUser=cibroker-admin\nGroup=cibroker-admin\nSupplementaryGroups=docker\n')
    writeFileSync(join(fix, 'units', 'other.service'), '[Service]\nUser=nobody\n')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const manifest = (access: AccessConfig) => manifestFor(host(access))
  const manifestFor = (h: ReturnType<typeof host>) => {
    const e = accessManifest(h)
    writeFileSync(join(man, 'airstack.env'), Object.entries(e).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  }
  const run = () => {
    const r = spawnSync('bash', [SCRIPT, '--logins'], {
      env: { PATH: process.env.PATH ?? '', SECURITY_FIXTURE_DIR: fix, STACKS_MANIFEST_DIR: man, SECURITY_STATE_DIR: join(root, 'state') },
      encoding: 'utf-8',
    })
    return (r.stdout ?? '').trim().split('\n').filter(Boolean)
  }
  const problems = (lines: string[]) => lines.filter((l) => /^(WARN|FAIL)\|/.test(l))

  it('does nothing without ACCESS_CONSOLE in a manifest (an older deploy)', () => {
    expect(run()).toEqual([])
  })

  it('a machine set up as declared: all OK', () => {
    manifest(ACCESS)
    const out = run()
    expect(problems(out)).toEqual([])
    expect(out).toContain('OK|logins:console|kvmroot: password set, only on tty1 ttyS0, no SSH')
    expect(out).toContain('OK|logins:su|only the sudo group may use su')
    expect(out).toContain('OK|logins:ssh-password|adminroot: password locked')
    expect(out.find((l) => l.startsWith('OK|logins:accounts|'))).toMatch(/privileged account\(s\) as declared/)
  })

  it('an undeclared console login warns; false is an INFO', () => {
    manifest({ ...ACCESS, console: { kind: 'undeclared' } })
    expect(run()).toContain('WARN|logins:console|no console login declared (host.console in the machine file; false = opt out)')
    manifest({ ...ACCESS, console: { kind: 'none' } })
    expect(run()).toContain('INFO|logins:console|none (host.console: false)')
  })

  it('console user without a password, with SSH keys, or with SSH allowed: one WARN naming each problem', () => {
    writeFileSync(join(fix, 'passwd_S.kvmroot'), 'kvmroot L 2026-11-29 0 99999 7 -1\n')
    writeFileSync(join(fix, 'keys_users'), 'adminroot\nkvmroot\n')
    writeFileSync(join(fix, 'sshd_T'), 'port 222\n')
    manifest(ACCESS)
    const w = run().find((l) => l.startsWith('WARN|logins:console|'))!
    expect(w).toMatch(/no usable password/)
    expect(w).toMatch(/has SSH keys/)
    expect(w).toMatch(/can log in over SSH/)
  })

  it('external console user: checks only that it exists and has a password', () => {
    writeFileSync(join(fix, 'passwd_S.adminroot'), 'adminroot P 2026-07-18 0 99999 7 -1\n')
    manifest({ ...ACCESS, console: { kind: 'external', user: 'adminroot' }, sshPassword: undefined })
    expect(run()).toContain('OK|logins:console|adminroot: password set (set up by hand)')
  })

  it('su wheel off on the machine and an SSH admin with a password: WARN', () => {
    writeFileSync(join(fix, 'pam_su'), 'auth       sufficient pam_rootok.so\n# auth       required   pam_wheel.so\n')
    writeFileSync(join(fix, 'passwd_S.adminroot'), 'adminroot P 2026-07-18 0 99999 7 -1\n')
    manifest(ACCESS)
    const p = problems(run())
    expect(p).toContain('WARN|logins:su|any user with a password may use su (host.su: wheel, but pam_wheel is off)')
    expect(p).toContain('WARN|logins:ssh-password|adminroot has a password (host.ssh.password: locked)')
  })

  it('undeclared privileged accounts and undeclared extra rights WARN', () => {
    writeFileSync(join(fix, 'sudoers'), MACHINE.sudoers + 'ubuntu ALL=(ALL) NOPASSWD:ALL\n')
    writeFileSync(join(fix, 'keys_users'), 'adminroot\nubuntu\n')
    manifest({ ...ACCESS, accounts: {} })
    const p = problems(run())
    expect(p).toContain('WARN|logins:accounts|undeclared privileged account ubuntu: sudo ALL, SSH keys (declare it in host.accounts)')
    expect(p).toContain('WARN|logins:accounts|undeclared privileged account cibroker-admin: docker (systemd) (declare it in host.accounts)')
    expect(p).toContain('WARN|logins:accounts|deployuser has sudo /usr/local/bin/airstack /usr/local/sbin/ci-broker-runnerctl, expected /usr/local/bin/airstack')
  })

  it('keys from host.ssh.authorizedKeys (managed file) do not WARN; keys in the home folder do', () => {
    const h = { ...host(ACCESS), users: { ...host(ACCESS).users, dev: ['deployuser', 'ubuntu'] } }
    const warn = 'WARN|logins:accounts|ubuntu has SSH keys but is not the SSH admin'
    manifestFor(h)
    writeFileSync(join(fix, 'keys_users'), 'adminroot\nubuntu managed\n')
    writeFileSync(join(fix, 'sshd_T.ubuntu'), 'port 222\nauthorizedkeysfile /etc/airstack/ssh-keys/%u\n')
    expect(problems(run())).not.toContain(warn)
    // Managed file, but sshd no longer reads it (the Match file is gone): home keys are live again.
    writeFileSync(join(fix, 'sshd_T.ubuntu'), 'port 222\nauthorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2\n')
    expect(problems(run())).toContain(warn)
    writeFileSync(join(fix, 'keys_users'), 'adminroot\nubuntu\n')
    expect(problems(run())).toContain(warn)
  })

  it('an undeclared user with managed keys names them; a console user with managed keys still WARNs', () => {
    writeFileSync(join(fix, 'sudoers'), MACHINE.sudoers + 'ubuntu ALL=(ALL) NOPASSWD:ALL\n')
    writeFileSync(join(fix, 'keys_users'), 'adminroot\nubuntu managed\nkvmroot managed\n')
    for (const u of ['ubuntu', 'kvmroot']) writeFileSync(join(fix, `sshd_T.${u}`), 'authorizedkeysfile /etc/airstack/ssh-keys/%u\n')
    manifest({ ...ACCESS, accounts: {} })
    const p = problems(run())
    expect(p).toContain('WARN|logins:accounts|undeclared privileged account ubuntu: sudo ALL, SSH keys (host.ssh.authorizedKeys) (declare it in host.accounts)')
    expect(p.find((l) => l.startsWith('WARN|logins:console|'))).toMatch(/has SSH keys/)
  })

  it('a dev user in the docker group WARNs', () => {
    writeFileSync(join(fix, 'group'), 'sudo:x:27:\ndocker:x:986:stackroot,deployuser\nairstack-admin:x:980:deployuser\n')
    manifest(ACCESS)
    expect(problems(run())).toContain('WARN|logins:accounts|deployuser has docker (group), expected none')
  })
})
