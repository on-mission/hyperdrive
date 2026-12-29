import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 30_000,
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
