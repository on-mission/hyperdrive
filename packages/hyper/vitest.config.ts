import { defineConfig } from 'vitest/config'

const slowRunner =
  process.platform === 'win32' ||
  (process.platform === 'darwin' && process.arch === 'x64')

export default defineConfig({
  test: {
    // GitHub's Windows and Intel Mac runners were far slower than an arm64
    // Mac on the 0.2.0 release runs (file syncs, process starts and plain
    // CPU), so their default budgets are larger. Explicit budgets are unchanged.
    testTimeout: slowRunner ? 120_000 : 30_000,
    hookTimeout: slowRunner ? 30_000 : 10_000,
    // A poll waits for background index work, which is paced and runs much
    // slower on those runners; a poll that names its own timeout keeps it.
    expect: { poll: { timeout: slowRunner ? 10_000 : 1_000 } },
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
