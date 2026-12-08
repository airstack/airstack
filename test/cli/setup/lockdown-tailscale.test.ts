import { describe, it, expect } from 'vitest'
import {
  lockdownTailscale, parseTailscaleStatus, addressMatches, publicRules, hasTailnetRule, rescueUnits, RESCUE_UNIT,
} from '../../../cli/setup/lockdown-tailscale'
import { sshPortToKeep, withoutSsh } from '../../../cli/plugins/tailscale/index'
import { SetupFailed, type SetupContext } from '../../../cli/setup/context'
import type { HostConfig } from '../../../cli/types'

const TS_IP = '100.64.0.7'
const status = (o: Record<string, unknown> = {}) => JSON.stringify({
  BackendState: 'Running',
  Self: { TailscaleIPs: [TS_IP, 'fd7a:115c:a1e0::7'], DNSName: 'web-1.tail0000.ts.net.', ...o },
})

/** A fake box: UFW rules, the rescue timer, and every command in order. */
function fakeBox(opts: { status?: string; ufwActive?: boolean; divert?: boolean; denyTailnetRule?: boolean; timerWontStart?: boolean } = {}) {
  const st = { public: new Set(['222', '22']), tailnet: false, timer: false, units: [] as string[], log: [] as string[] }
  const ufw = () => [
    `Status: ${opts.ufwActive === false ? 'inactive' : 'active'}`, '', 'To                         Action      From', '--                         ------      ----',
    ...[...st.public].flatMap((p) => [`${p}/tcp                    ALLOW       Anywhere`, `${p}/tcp (v6)               ALLOW       Anywhere (v6)`]),
    ...(st.tailnet ? ['222/tcp on tailscale0       ALLOW       Anywhere                   # airstack ssh (tailscale)'] : []),
  ].join('\n')
  const run = async (cmd: string) => {
    st.log.push(cmd)
    const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 })
    if (cmd.includes('tailscale status --json')) return ok(opts.status ?? status())
    if (cmd === 'sudo ufw status') return ok(ufw())
    if (cmd.includes('iptables -C INPUT -j ts-input')) return ok(opts.divert ? 'divert\n' : 'nodivert\n')
    if (cmd.includes('command -v systemctl')) return ok('ok\n')
    if (cmd.includes('ufw allow in on tailscale0')) {
      if (opts.denyTailnetRule) return { stdout: '', stderr: 'ERROR: bad rule', exitCode: 1 }
      st.tailnet = true; return ok()
    }
    if (cmd.includes('sudo tee /etc/systemd/system/')) { st.units.push(cmd); return ok() }
    if (cmd.includes(`restart ${RESCUE_UNIT}.timer`)) { st.timer = !opts.timerWontStart; return ok() }
    if (cmd.includes(`disable --now ${RESCUE_UNIT}.timer`)) { st.timer = false; return ok() }
    if (cmd.startsWith('systemctl is-active')) return ok(st.timer ? 'active\nenabled\n' : 'inactive\ndisabled\n')
    const del = cmd.match(/ufw delete allow (\d+)\/tcp/)
    if (del) { st.public.delete(del[1]); return ok() }
    const allow = cmd.match(/^sudo ufw allow (\d+)\/tcp$/)
    if (allow) { st.public.add(allow[1]); return ok() }
    return ok()
  }
  return { st, remote: { run, rsync: async () => ({ exitCode: 0 }) } }
}

function ctxFor(box: ReturnType<typeof fakeBox>, host: Partial<HostConfig> = {}, flags: Partial<SetupContext['flags']> = {}): SetupContext {
  const h = {
    sshPort: 222, sshHardenedPort: 222, sshBootstrapPort: 22, sshUser: 'adminroot', sshKey: '~/.ssh/k',
    sshExpose: 'tailscale', sshTailscaleHost: TS_IP, consoleState: 'verified', ...host,
  } as HostConfig
  return {
    config: { host: h } as SetupContext['config'], projectRoot: '', sharedPaths: [],
    flags: { finalize: false, sysbox: false, undo: false, force: false, noLockRoot: false, quiet: true, ...flags },
    ssh: { host: TS_IP, port: 222, user: 'adminroot', keyPath: '~/.ssh/k' },
    remote: box.remote as SetupContext['remote'], persistSecret: async () => {},
  }
}

/** testSSH stub: answers from a list, one per call (true = works). */
const sshAnswers = (...a: boolean[]) => {
  const calls: string[] = []
  return { calls, testSSH: async (s: { host: string }) => { calls.push(s.host); return a.shift() ?? false }, log: () => {} }
}

describe('lockdown over tailscale', () => {
  it('opens tailscale0 before it closes the public port, and stops the rescue timer only after a new connection works', async () => {
    const box = fakeBox()
    const deps = sshAnswers(true, true)
    await lockdownTailscale(ctxFor(box), deps)
    expect([...box.st.public]).toEqual([])
    expect(box.st.tailnet).toBe(true)
    expect(box.st.timer).toBe(false)
    expect(deps.calls).toEqual([TS_IP, TS_IP])
    const i = (re: RegExp) => box.st.log.findIndex((c) => re.test(c))
    expect(i(/allow in on tailscale0/)).toBeLessThan(i(/restart airstack-ssh-rescue/))
    expect(i(/restart airstack-ssh-rescue/)).toBeLessThan(i(/ufw delete allow 222/))
    expect(box.st.log.slice(i(/ufw delete allow 222/)).some((c) => c.includes(`disable --now ${RESCUE_UNIT}.timer`))).toBe(true)
    expect(box.st.units).toHaveLength(2)
  })

  it('leaves the rescue timer running when the new connection fails after the change', async () => {
    const box = fakeBox()
    await expect(lockdownTailscale(ctxFor(box), sshAnswers(true, false))).rejects.toThrow(/rescue timer reopens public port 222 in 10 min/)
    expect(box.st.timer).toBe(true)
  })

  it.each([
    ['no verified console', {}, { consoleState: 'unverified' as const }, /no verified console login/],
    ['console: false', {}, { consoleState: 'none' as const }, /no verified console login/],
    ['tailscale stopped', { status: status().replace('Running', 'Stopped') }, {}, /tailscale is Stopped/],
    ['node key expires', { status: status({ KeyExpiry: '2027-06-01T00:00:00Z' }) }, {}, /node key expires/],
    ['wrong address', {}, { sshTailscaleHost: '100.64.0.99' }, /not this machine's tailnet address/],
    ['ufw inactive', { ufwActive: false }, {}, /UFW is not active/],
  ] as [string, Parameters<typeof fakeBox>[0], Partial<HostConfig>, RegExp][])('changes nothing when a check fails: %s', async (_name, boxOpts, host, msg) => {
    const box = fakeBox(boxOpts)
    const lines: string[] = []
    const ctx = ctxFor(box, host)
    if (host.sshTailscaleHost) ctx.ssh.host = host.sshTailscaleHost
    await expect(lockdownTailscale(ctx, { testSSH: async () => true, log: (l) => lines.push(l) })).rejects.toThrow(SetupFailed)
    expect(lines.join('\n')).toMatch(msg)
    expect(box.st.log.some((c) => /ufw (allow|delete)|systemctl (enable|restart)|sudo tee/.test(c))).toBe(false)
  })

  it('changes nothing when SSH over the tailnet does not work now', async () => {
    const box = fakeBox()
    await expect(lockdownTailscale(ctxFor(box), sshAnswers(false))).rejects.toThrow(/Nothing changed/)
    expect([...box.st.public].sort()).toEqual(['22', '222'])
  })

  it('stops before closing anything when the tailscale0 rule cannot be added', async () => {
    const box = fakeBox({ denyTailnetRule: true })
    await expect(lockdownTailscale(ctxFor(box), sshAnswers(true, true))).rejects.toThrow(/allow SSH on tailscale0/)
    expect(box.st.public.has('222')).toBe(true)
    expect(box.st.timer).toBe(false)
  })

  it('never removes a rescue timer when the tailnet test fails, even with --force', async () => {
    const box = fakeBox()
    await expect(lockdownTailscale(ctxFor(box), sshAnswers(true, false))).rejects.toThrow(/rescue timer reopens/)
    expect(box.st.timer).toBe(true)
    await expect(lockdownTailscale(ctxFor(box, {}, { force: true }), sshAnswers(false))).rejects.toThrow(/leaves any rescue timer in place/)
    expect(box.st.timer).toBe(true)
    expect(box.st.log.some((c) => c.includes('disable --now'))).toBe(false)
  })

  it('closes nothing when the rescue timer does not start', async () => {
    const box = fakeBox({ timerWontStart: true })
    await expect(lockdownTailscale(ctxFor(box), sshAnswers(true, true))).rejects.toThrow(/rescue timer did not start/)
    expect(box.st.public.has('222')).toBe(true)
  })

  it('tests the hardened port even when this run connected on another port', async () => {
    const box = fakeBox()
    const ctx = ctxFor(box)
    ctx.ssh.port = 22
    const ports: number[] = []
    await lockdownTailscale(ctx, { testSSH: async (s) => { ports.push(s.port); return true }, log: () => {} })
    expect(ports).toEqual([222, 222])
  })

  it('refuses when airstack does not dial the tailnet address', async () => {
    const box = fakeBox()
    const ctx = ctxFor(box)
    ctx.ssh.host = '192.0.2.10'
    await expect(lockdownTailscale(ctx, sshAnswers(true, true))).rejects.toThrow(/does not connect over the tailnet/)
  })

  it('is a no-op on a box that is already locked down', async () => {
    const box = fakeBox()
    await lockdownTailscale(ctxFor(box), sshAnswers(true, true))
    const before = box.st.log.length
    await lockdownTailscale(ctxFor(box), sshAnswers(true))
    expect(box.st.log.slice(before).some((c) => /systemctl (enable|restart)|ufw delete|allow in on/.test(c))).toBe(false)
  })

  it('--undo reopens the public port and keeps the tailscale0 rule', async () => {
    const box = fakeBox()
    await lockdownTailscale(ctxFor(box), sshAnswers(true, true))
    await lockdownTailscale(ctxFor(box, {}, { undo: true }), sshAnswers())
    expect(box.st.public.has('222')).toBe(true)
    expect(box.st.tailnet).toBe(true)
  })
})

describe('rescue units', () => {
  it('survive a reboot: installed unit files, fire after the delay (again from boot after a reboot), then disable themselves', () => {
    const u = rescueUnits(222)
    expect(u.timer).toMatch(/OnActiveSec=10min/)
    expect(u.timer).not.toMatch(/OnBootSec/)  // would fire at once on a box that booted long ago
    expect(u.timer).toMatch(/WantedBy=timers.target/)
    expect(u.service).toMatch(/ufw allow 222\/tcp/)
    expect(u.service).toMatch(new RegExp(`systemctl disable ${RESCUE_UNIT}.timer`))
  })
})

describe('tailscale plugin and the SSH port', () => {
  it('leaves the SSH port to lockdown only with expose: tailscale', () => {
    const rules = [{ port: 222, proto: 'tcp' as const }, { port: 8317, proto: 'tcp' as const }, { port: 222, proto: 'udp' as const }]
    expect(sshPortToKeep({ sshExpose: 'public', sshHardenedPort: 222 })).toBeUndefined()
    expect(withoutSsh(rules, sshPortToKeep({ sshExpose: 'tailscale', sshHardenedPort: 222 }))).toEqual(rules.slice(1))
    expect(withoutSsh(rules, undefined)).toEqual(rules)
  })
})

describe('lockdown-tailscale parsers', () => {
  it('reads tailscale status; no KeyExpiry means the key never expires', () => {
    const s = parseTailscaleStatus(status())
    expect(s).toEqual({ backendState: 'Running', keyExpiry: '', ips: [TS_IP, 'fd7a:115c:a1e0::7'], dnsName: 'web-1.tail0000.ts.net' })
    expect(() => parseTailscaleStatus('{}')).toThrow(/no Self/)
  })

  it('matches an IP, the MagicDNS name, or its short name', () => {
    const s = parseTailscaleStatus(status())
    for (const a of [TS_IP, 'web-1.tail0000.ts.net', 'web-1', 'WEB-1.tail0000.ts.net.']) expect(addressMatches(a, s)).toBe(true)
    for (const a of ['web-2', '100.64.0.8', 'tail0000.ts.net']) expect(addressMatches(a, s)).toBe(false)
  })

  it('tells public rules from tailscale0 rules', () => {
    const out = ['222/tcp ALLOW Anywhere', '222/tcp (v6) ALLOW Anywhere (v6)', '2222/tcp ALLOW Anywhere', '222/tcp on tailscale0 ALLOW Anywhere', '8317/tcp on tailscale0 ALLOW Anywhere'].join('\n')
    expect(publicRules(out, 222)).toHaveLength(2)
    expect(hasTailnetRule(out, 222)).toBe(true)
    expect(hasTailnetRule(out, 8317)).toBe(true)
    expect(hasTailnetRule(out, 2222)).toBe(false)
  })
})
