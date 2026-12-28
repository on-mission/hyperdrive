import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 30_000,
    // Package-local runs keep their own roots and test discovery.
    ...(process.cwd() === import.meta.dirname && {
      projects: ['packages/hyper/vitest.config.ts', 'apps/hyper-cli']
    })
  }
})
