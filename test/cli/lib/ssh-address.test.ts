import { describe, it, expect } from 'vitest'
import { sshAddress, sshConfigFromHost } from '../../../cli/lib/ssh'
import type { HostConfig } from '../../../cli/types'

const host = (h: Partial<HostConfig>) => ({ ip: '192.0.2.10', sshPort: 222, sshUser: 'adminroot', sshKey: '', sshExpose: 'public', sshTunnelHostname: '', ...h }) as HostConfig

describe('sshAddress', () => {
  it('dials the tailnet address only with expose: tailscale', () => {
    expect(sshAddress(host({}))).toBe('192.0.2.10')
    expect(sshAddress(host({ sshTailscaleHost: '100.64.0.7' }))).toBe('192.0.2.10')
    expect(sshAddress(host({ sshExpose: 'tailscale', sshTailscaleHost: '100.64.0.7' }))).toBe('100.64.0.7')
    expect(sshConfigFromHost(host({ sshExpose: 'tailscale', sshTailscaleHost: 'web-1' }))).toMatchObject({ host: 'web-1', viaTunnel: false })
  })
})
