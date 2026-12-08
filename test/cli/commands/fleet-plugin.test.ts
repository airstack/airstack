import { describe, expect, it } from 'vitest'
import { pickPluginCommand, type PluginCommandOffer } from '../../../cli/commands/fleet'

const offers: PluginCommandOffer[] = [
  { ref: 'airstack/cloudflare', unit: 'airstack', command: 'cf-tunnel' },
  { ref: 'airstack/tailscale', unit: 'airstack', command: 'tailscale' },
  { ref: 'multi', unit: 'airstack', command: 'status' },
  { ref: 'multi', unit: 'airstack', command: 'sync' },
  { ref: 'other', unit: 'web', command: 'status' },
]

describe('pickPluginCommand (fleet plugin <machine> <ref> …)', () => {
  it('a ref with one command takes the args directly', () => {
    expect(pickPluginCommand(offers, ['airstack/cloudflare', 'verify'])).toMatchObject({ ok: true, offer: { command: 'cf-tunnel' }, args: ['verify'] })
  })

  it('also accepts the command name after the ref', () => {
    expect(pickPluginCommand(offers, ['airstack/tailscale', 'tailscale', 'status'])).toMatchObject({ ok: true, args: ['status'] })
  })

  it('a ref with several commands needs the command name', () => {
    expect(pickPluginCommand(offers, ['multi', 'sync', '-n'])).toMatchObject({ ok: true, offer: { command: 'sync' }, args: ['-n'] })
    const r = pickPluginCommand(offers, ['multi', 'nope'])
    expect(r).toMatchObject({ ok: false, message: 'multi has several commands: name one' })
  })

  it('old form: a command name that one plugin offers works, with a deprecation note', () => {
    const r = pickPluginCommand(offers, ['cf-tunnel', 'verify'])
    expect(r).toMatchObject({ ok: true, offer: { ref: 'airstack/cloudflare' }, args: ['verify'] })
    expect(r.ok && r.deprecated).toMatch(/use 'fleet plugin <machine> airstack\/cloudflare …'/)
  })

  it('old form: a command name that several plugins offer fails and lists them (no first match)', () => {
    const r = pickPluginCommand(offers, ['status'])
    expect(r).toMatchObject({ ok: false, message: "several plugins have a command 'status': name the plugin ref" })
    expect(!r.ok && r.list).toEqual(['multi status  (airstack)', 'other status  (web)'])
  })

  it('one ref in two units needs --unit', () => {
    const two: PluginCommandOffer[] = [
      { ref: 'airstack/backup', unit: 'a', command: 'backup' },
      { ref: 'airstack/backup', unit: 'b', command: 'backup' },
    ]
    expect(pickPluginCommand(two, ['airstack/backup', 'run'])).toMatchObject({ ok: false, message: 'airstack/backup is used by several units (a, b): add --unit <name>' })
    expect(pickPluginCommand(two, ['backup', 'run'])).toMatchObject({ ok: false, message: 'airstack/backup is used by several units (a, b): add --unit <name>' })
  })

  it('unknown: lists what the machine offers', () => {
    const r = pickPluginCommand(offers, ['nope'])
    expect(r).toMatchObject({ ok: false })
    expect(!r.ok && r.list).toContain('airstack/cloudflare cf-tunnel  (airstack)')
  })
})
