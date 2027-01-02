// Host config: turn the raw `host:` mapping into a full HostConfig.
//
// Settings that change a machine have NO default here (issue #13): users.sudo, users.stack,
// ssh.port, dockerSubnet. A missing one stays empty and REQUIRED_HOST_KEYS makes loadMachine fail.
// Kept: values derived from other keys or the machine name, connection-only values for a fresh box.

import type { Plain } from '../merge.js'
import type { HostConfig, SshExpose } from './types.js'

export const SSH_EXPOSE: SshExpose[] = ['public', 'tunnel', 'tailscale']

export function normalizeHost(h: Plain, machine: string): HostConfig {
  const ssh = (h.ssh ?? {}) as Plain
  const users = (h.users ?? {}) as Plain
  const sudo = String(users.sudo ?? '')
  // ssh.port is the port of the finished machine; a fresh box answers on bootstrapPort.
  const port = Number(ssh.port ?? 0)
  return {
    hostname: String(h.hostname ?? machine),
    ip: String(h.ip ?? ''),
    timezone: String(h.timezone ?? ''),
    ssh: {
      user: String(ssh.user ?? sudo),
      port,
      key: String(ssh.key ?? ''),
      hardenedPort: port,
      bootstrapPort: Number(ssh.bootstrapPort ?? 22),
      bootstrapUser: String(ssh.bootstrapUser ?? 'root'),
      // machine.ts fails on any other value; 'public' only stands in so later code has a valid value.
      expose: SSH_EXPOSE.includes(String(ssh.expose ?? 'public') as SshExpose) ? (String(ssh.expose ?? 'public') as SshExpose) : 'public',
      tunnelHostname: String(ssh.tunnelHostname ?? ''),
      tailscaleHost: String(ssh.tailscaleHost ?? ''),
    },
    users: {
      sudo,
      stack: String(users.stack ?? ''),
      dev: Array.isArray(users.dev) ? users.dev.map(String) : [],
      brewOwner: String(users.brewOwner ?? ''),
      admins: Array.isArray(users.admins) ? users.admins.map(String) : [],
    },
    dockerSubnet: String(h.dockerSubnet ?? ''),
    // host.swap: a size (8G, 512M) or none. Missing = '' (harden creates no swap; fleet check warns).
    swap: h.swap === undefined || h.swap === null ? '' : String(h.swap),
    // host.mail: off or keep. Missing = '' (airstack does not touch mail).
    mail: h.mail === undefined || h.mail === null ? '' : String(h.mail),
    // Filled by loadMachine (parseAccess), which also reports its issues.
    access: { console: { kind: 'undeclared' }, accounts: {} },
  }
}

/** host.swap: a swap file size such as 8G or 512M, or none. */
export const SWAP_RE = /^(none|[1-9][0-9]*[MG])$/

/** Keys a machine file must set (no code defaults), with an example for the error message. */
export const REQUIRED_HOST_KEYS: [string, (h: Plain) => unknown, string][] = [
  ['host.users.sudo', (h) => (h.users as Plain | undefined)?.sudo, 'the SSH admin with full sudo, e.g. adminroot'],
  ['host.users.stack', (h) => (h.users as Plain | undefined)?.stack, 'the stack owner (root Docker, no login), e.g. stackroot'],
  ['host.ssh.port', (h) => (h.ssh as Plain | undefined)?.port, 'the SSH port of the finished machine, e.g. 222'],
  ['host.dockerSubnet', (h) => h.dockerSubnet, 'the subnet of the shared Docker network, e.g. 10.200.0.0/24'],
]
