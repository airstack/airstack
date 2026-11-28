// Built-in CLIProxyAPI plugin — runs router-for-me/CLIProxyAPI as a container.
//
// Config + OAuth tokens are VPS-only state in {installDir}/.cliproxyapi/
// (config.yaml, auths/, logs/). Deploy never syncs or deletes that directory;
// copy config.yaml there once by hand (see docs/CLIPROXYAPI.md).
//
// Config schema (under plugins.cliproxyapi in machines/<m>.yaml or airstack.yaml):
//   image: eceasy/cli-proxy-api:v8.1.8   # required: airstack pins no versions (airstack fleet images)
//   memory: 1G                           # optional container memory limit
//   usageServer:                         # optional: simple10/cliproxyapi-usage-server sidecar + proxy plugin mounts
//     uid: 1002                          # required: UID/GID that can read transcriptsDir
//     gid: 1002
//     transcriptsDir: /home/deployuser/.claude/projects   # required: Claude Code transcripts (mounted read-only)
//     version: 0.1.2                     # required: git tag v<version>, built ON the VPS
//     repo: https://github.com/simple10/cliproxyapi-usage-server.git   # optional
//     port: 18090                        # optional; loopback only
//   See docs/CLIPROXYAPI.md ("usage-server") for what deploy does and does not do.

import type { Plugin, DeployContext } from '../../types.js'
import { requireImage } from '../../lib/images.js'
import { resolveUsageServer, usageServerBuild, usageServerKeepOwner, usageServerPostSync } from './usage-server.js'

async function postSyncHook(ctx: DeployContext): Promise<void> {
  if (!ctx.remote) return
  const dir = `${ctx.config.stack.installDir}/.cliproxyapi`

  // Without config.yaml, Docker would bind-mount an empty *directory* in its place.
  const cfg = await ctx.remote.run(`sudo test -f ${dir}/config.yaml && echo ok`)
  if (cfg.stdout.trim() !== 'ok') {
    ctx.errors.push({
      phase: 'post-sync',
      message: `[cliproxyapi] ${dir}/config.yaml is missing. Copy it to the machine first (see docs/CLIPROXYAPI.md).`,
      fatal: true,
    })
    return
  }

  await ctx.remote.run(`sudo mkdir -p ${dir}/auths ${dir}/logs && sudo chmod 700 ${dir} ${dir}/auths`)
  // OAuth tokens: files owner-only too, so they stay private if a parent dir mode ever loosens.
  await ctx.remote.run(`sudo find ${dir}/auths -type f -exec chmod 600 {} +`)

  // allow-remote: true would expose the management API to every tailnet peer.
  const remote = await ctx.remote.run(`sudo grep -E '^\\s*allow-remote:\\s*true' ${dir}/config.yaml`)
  if (remote.exitCode === 0) {
    ctx.log.warn('[cliproxyapi] management.allow-remote is true, so every machine on the tailnet can reach the management API')
  }
}

export function register(config: unknown): Plugin {
  const c = (config ?? {}) as { image?: unknown; usageServer?: unknown }
  requireImage('cliproxyapi', 'image', c.image, 'eceasy/cli-proxy-api')
  // Fills defaults (repo, port) into the config object the templates read.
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
    tracked: ['.cliproxyapi/config.yaml', ...(us ? ['.usage-server/usage-server.env'] : [])],
    redact: [{
      files: ['config.yaml', '.cliproxyapi/config.yaml'],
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
