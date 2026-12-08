// Built-in pmg plugin — checks SafeDep pmg (package manager guard) on a machine and keeps its
// shims working after Homebrew upgrades. docs/PMG.md
//
// Config schema (under plugins in machines/<m>.yaml; machine scope):
//   airstack/pmg:
//     users: [devuser]        # accounts that use pmg shims (required)
//     repair: true            # optional, default false: the 15-minute host_alerter run repairs
//                             # broken shims with `pmg setup install` as that user
//     bin: /home/linuxbrew/.linuxbrew/bin/pmg   # optional: the pmg on PATH (Homebrew's link)
//
// airstack never installs pmg. Homebrew does. This plugin only reads, and repairs shims when asked.
//
// Hooks:
//   pre-stage — PMG_USERS, PMG_REPAIR, PMG_BIN into the machine manifest (/etc/airstack/stacks/*.env).
//               Node commands read them from there (root-owned), never from a user file.
//
// Node commands (airstack machine plugin airstack/pmg <command>): check, doctor, repair (node.ts).

import type { DeployContext, Plugin } from '../../types.js'
import { node } from './node.js'

export { node }

export const DEFAULT_BIN = '/home/linuxbrew/.linuxbrew/bin/pmg'
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/
const PATH_RE = /^\/[\w./+-]+$/

export interface PmgConfig {
  users: string[]
  repair: boolean
  bin: string
}

export function parseConfig(raw: unknown): PmgConfig {
  const obj = (raw ?? {}) as Record<string, unknown>
  if (typeof obj !== 'object' || Array.isArray(obj)) throw new Error('[pmg] the plugin config must be a mapping')
  const known = ['users', 'repair', 'bin']
  for (const k of Object.keys(obj)) if (!known.includes(k)) throw new Error(`[pmg] unknown key '${k}' (keys: ${known.join(', ')})`)
  if (!Array.isArray(obj.users) || obj.users.length === 0) throw new Error('[pmg] users is required: the accounts that use pmg shims, e.g. users: [devuser]')
  const users = obj.users.map(String)
  for (const u of users) {
    if (!USER_RE.test(u)) throw new Error(`[pmg] users: '${u}' is not a valid user name`)
    if (u === 'root') throw new Error('[pmg] users: root is not allowed (pmg shims belong to a login account)')
  }
  if (obj.repair !== undefined && typeof obj.repair !== 'boolean') throw new Error('[pmg] repair must be true or false')
  const bin = obj.bin === undefined ? DEFAULT_BIN : String(obj.bin)
  if (!PATH_RE.test(bin)) throw new Error(`[pmg] bin must be an absolute path, got '${bin}'`)
  return { users: [...new Set(users)], repair: obj.repair === true, bin }
}

/** Unwise but valid choices: warn, do not fail. */
export function configWarnings(config: PmgConfig, ctx: Pick<DeployContext, 'config'>): string[] {
  const out: string[] = []
  const host = ctx.config.host
  const known = new Set([...(host.devUsers ?? []), host.brewOwner, host.sudoUser].filter(Boolean))
  for (const u of config.users) {
    if (!known.has(u)) out.push(`[pmg] users: '${u}' is not in host.users.dev, brewOwner or sudo. Check the name.`)
  }
  const plugins = (ctx.config.plugins ?? {}) as Record<string, { crons?: Record<string, unknown> } | undefined>
  const crons = { ...(plugins['airstack/cron']?.crons ?? {}), ...(plugins.cron?.crons ?? {}) }
  if (!crons.host_alerter) {
    out.push('[pmg] no host_alerter cron: nothing runs the pmg checks on their own' + (config.repair ? ', so repair: true does nothing' : '') + '. Add crons.host_alerter under plugins.airstack/cron (docs/PMG.md).')
  }
  return out
}

async function preStageHook(ctx: DeployContext, raw: unknown): Promise<void> {
  const config = parseConfig(raw)
  const e = ctx.manifest.entries
  e.PMG_USERS = config.users.join(' ')
  e.PMG_REPAIR = String(config.repair)
  e.PMG_BIN = config.bin
  for (const w of configWarnings(config, ctx)) ctx.errors.push({ phase: 'pre-stage', fatal: false, message: w })
}

export function register(config: unknown): Plugin {
  parseConfig(config) // a bad block fails `fleet check` and deploy before anything runs
  return {
    name: 'pmg',
    scope: 'machine',
    hooks: { 'pre-stage': preStageHook },
  }
}
