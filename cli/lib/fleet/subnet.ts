// host.dockerSubnet: the IPv4 subnet of the shared Docker network, and addresses derived from it.

/** The cloudflared address on the shared network (bridge mode) is this host number of the subnet. */
export const CLOUDFLARED_HOST = 100

/** Parse an IPv4 CIDR subnet ("10.200.0.0/24"). Null when it is not one, or too small for any host (/31, /32). */
export function parseIPv4Cidr(subnet: string): { base: number; size: number } | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(subnet.trim())
  if (!m) return null
  const octets = m.slice(1, 5).map(Number)
  const bits = Number(m[5])
  if (octets.some((o) => o > 255) || bits > 30) return null
  const ip = octets.reduce((a, o) => a * 256 + o, 0)
  const size = 2 ** (32 - bits)
  return { base: ip - (ip % size), size }
}

/**
 * Host number `n` of an IPv4 subnet: subnetHost('10.200.0.0/24', 100) = '10.200.0.100'.
 * '' when the subnet is not IPv4 CIDR or has no host `n`.
 */
export function subnetHost(subnet: string, n: number): string {
  const s = parseIPv4Cidr(subnet)
  if (!s || n < 1 || n > s.size - 2) return ''
  const host = s.base + n
  return [24, 16, 8, 0].map((b) => Math.floor(host / 2 ** b) % 256).join('.')
}
