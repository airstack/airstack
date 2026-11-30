import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.{mjs,ts}'],
    // Never read or write the real ~/.config/airstack (secrets keys, unlock settings) in tests.
    env: { AIRSTACK_CONFIG_DIR: join(tmpdir(), `airstack-test-config-${process.pid}`), AIRSTACK_SECRETS_KEY: '' },
  },
})
