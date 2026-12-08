// Built-in CLIProxyAPI plugin — runs router-for-me/CLIProxyAPI as a container.
//
// Config + OAuth tokens are VPS-only state in {installDir}/.cliproxyapi/
// (config/config.yaml, auths/, logs/). Deploy never syncs or deletes that directory;
// copy config.yaml into config/ once by hand (see docs/CLIPROXYAPI.md).
//
// Config schema (under plugins.cliproxyapi in machines/<m>.yaml or airstack.yaml):
//   image: eceasy/cli-proxy-api:v8.1.8   # required: airstack pins no versions (airstack fleet images)
//   memory: 1G                           # required: container memory limit
//   usageServer:                         # optional: simple10/cliproxyapi-usage-server sidecar + proxy plugin mounts
//     uid: 1002                          # required: UID/GID that can read transcriptsDir
//     gid: 1002
//     transcriptsDir: /home/devuser/.claude/projects   # required: Claude Code transcripts (mounted read-only)
//     version: 0.1.2                     # required: git tag v<version>, built ON the VPS
//     repo: https://github.com/simple10/cliproxyapi-usage-server.git   # required: git repo it is built from
//     port: 18090                        # required; loopback only
//     memory: 512M                       # required: container memory limit
//   No code defaults for settings that change the machine (issue #15): the fleet config sets them.
//   See docs/CLIPROXYAPI.md ("usage-server") for what deploy does and does not do.

import type { Plugin, DeployContext } from '../../types.js'
import { requireImage } from '../../lib/images.js'
import { requireMemory } from '../../lib/plugin-settings.js'
import { resolveUsageServer, usageServerBuild, usageServerKeepOwner, usageServerPostSync } from './usage-server.js'

/** The proxy config, relative to the unit install dir. A directory is mounted, not this file (see the compose template). */
export const CONFIG_FILE = '.cliproxyapi/config/config.yaml'

async function postSyncHook(ctx: DeployContext): Promise<void> {
  if (!ctx.remote) return
  const dir = `${ctx.config.stack.installDir}/.cliproxyapi`
  const cfgFile = `${ctx.config.stack.installDir}/${CONFIG_FILE}`

  // The proxy cannot start without its config. Before the config/ layout it sat at
  // .cliproxyapi/config.yaml; name the move so the fix is one command.
  const cfg = await ctx.remote.run(`sudo test -f ${cfgFile} && echo ok || { sudo test -f ${dir}/config.yaml && echo old; }`)
  if (cfg.stdout.trim() !== 'ok') {
    const old = cfg.stdout.trim() === 'old'
    ctx.errors.push({
      phase: 'post-sync',
      message: old
        ? `[cliproxyapi] ${cfgFile} is missing, but ${dir}/config.yaml exists (old layout). Stop the proxy, then: sudo mkdir -p ${dir}/config && sudo mv ${dir}/config.yaml ${cfgFile}`
        : `[cliproxyapi] ${cfgFile} is missing. Copy it to the machine first (see docs/CLIPROXYAPI.md).`,
      fatal: true,
    })
    return
  }

  await ctx.remote.run(`sudo mkdir -p ${dir}/auths ${dir}/logs && sudo chmod 700 ${dir} ${dir}/config ${dir}/auths`)
  // OAuth tokens: files owner-only too, so they stay private if a parent dir mode ever loosens.
  await ctx.remote.run(`sudo find ${dir}/auths -type f -exec chmod 600 {} +`)

  // allow-remote: true would expose the management API to every tailnet peer.
  const remote = await ctx.remote.run(`sudo grep -E '^\\s*allow-remote:\\s*true' ${cfgFile}`)
  if (remote.exitCode === 0) {
    ctx.log.warn('[cliproxyapi] management.allow-remote is true, so every machine on the tailnet can reach the management API')
  }
}

export function register(config: unknown): Plugin {
  const c = (config ?? {}) as { image?: unknown; usageServer?: unknown; memory?: unknown }
  requireImage('cliproxyapi', 'image', c.image, 'eceasy/cli-proxy-api')
  requireMemory('cliproxyapi', 'memory', c.memory, 'the proxy container memory limit, e.g. memory: 1G')
  const us = resolveUsageServer(c.usageServer)
  const composeServices = [{
    name: 'cli-proxy-api',
    template: 'templates/cliproxyapi.docker-compose.yml.hbs',
  }]
  if (us) {
    composeServices.push({
      name: 'usage-server',
      template: 'templates/usage-server.docker-compose.yml.hbs',
    })
  }
  return {
    name: 'cliproxyapi',
    scope: 'stack',
    composeServices,
    // Secrets in the proxy's config.yaml: client keys, the management key and
    // provider keys (gemini/claude/codex/openai-compatibility entries).
    // Generic redaction also catches these; the rule makes it certain.
    // Box-owned: the proxy and its management API edit these on the machine.
    tracked: [CONFIG_FILE, ...(us ? ['.usage-server/usage-server.env'] : [])],
    redact: [{
      files: ['config.yaml', CONFIG_FILE],
      keys: ['api-keys', 'api-key', 'api-key-entries', 'secret-key', 'headers', 'generative-language-api-key'],
    }],
    hooks: {
      ...(us ? { 'pre-stage': async (ctx: DeployContext) => usageServerKeepOwner(ctx) } : {}),
      'post-sync': async (ctx: DeployContext) => {
        await postSyncHook(ctx)
        // postSyncHook returns early (with a fatal error) when config.yaml is missing.
        if (us && !ctx.errors.some(e => e.fatal)) await usageServerPostSync(ctx, us)
      },
      ...(us ? { build: async (ctx: DeployContext) => usageServerBuild(ctx, us) } : {}),
    },
  }
}
