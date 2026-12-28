/**
 * Versions that the templates write: `airstack init`, `examples/fleet` and the docs.
 *
 * These are NOT defaults. The plugins never read them: a machine runs the version its fleet config
 * sets, so an airstack update never changes a machine. A new fleet starts with these versions.
 *
 * Before a release, bump them to the newest versions. test/cli/lib/template-versions.test.ts
 * names each example or doc that still has another version.
 */
export const TEMPLATE_VERSIONS = {
  cloudflared: '2026.12.2',
  cliProxyApi: 'v8.1.40',
  usageServer: '0.1.9',
} as const
