import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // GitHub's Windows runners were 20 to 100 times slower than an arm64 Mac
    // on the 0.2.0 release runs (file syncs and process starts), so their
    // default budgets are larger. Explicit per-test budgets are unchanged.
    testTimeout: process.platform === 'win32' ? 120_000 : 30_000,
    hookTimeout: process.platform === 'win32' ? 30_000 : 10_000,
    // Helper programs start through tsx. Its store is shared by the whole
    // machine and listed in full at every start, which can take many seconds.
    env: { TSX_DISABLE_CACHE: '1' },
    // Gives the run its own XDG state folder. See
    // src/test/state-home.run-setup.ts.
    globalSetup: [
      './src/test/state-home.run-setup.ts',
      './src/test/node-stand-in.run-setup.ts',
      './src/test/keeper.run-setup.ts'
    ],
    setupFiles: ['./src/test/state-home.setup.ts']
  }
})
