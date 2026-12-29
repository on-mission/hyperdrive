import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { loginShellEnvironment } from '../../platform/login-shell-environment.js'
import { antigravityProcessEnvironment } from '../antigravity/environment.js'
import { ClaudeEnvironment } from '../claude/environment.js'
import { codexProcessEnvironment } from '../codex/environment.js'
import { workerEnvironment } from '../cursor/worker-client.js'
import { grokProcessEnvironment } from '../grok-cli/environment.js'

const bus = 'DBUS_SESSION_BUS_ADDRESS'
const runtime = 'XDG_RUNTIME_DIR'

// The environment each vendor process is started with, through the builder
// its start path calls. Claude's is the spawn environment the SDK hands back
// (runtime.ts gives the SDK the session environment as its `env`).
const vendors: ReadonlyArray<{
  vendor: string
  environment: () => Readonly<Record<string, string>>
}> = [
  {
    vendor: 'Claude',
    environment: () => {
      const session = ClaudeEnvironment.forSession(
        ClaudeEnvironment.base({ clientName: 'test' })
      )
      return ClaudeEnvironment.forSpawn(session, session)
    }
  },
  { vendor: 'Codex', environment: () => codexProcessEnvironment({}) },
  { vendor: 'Antigravity', environment: () => antigravityProcessEnvironment() },
  { vendor: 'Grok', environment: () => grokProcessEnvironment({}) },
  { vendor: 'Cursor', environment: () => workerEnvironment() }
]

const state: {
  root: string
  server: Server | null
  liveSocket: string
  liveFolder: string
} = { root: '', server: null, liveSocket: '', liveFolder: '' }

const windows = process.platform === 'win32'

beforeAll(async () => {
  if (windows) return
  // Short: a Unix socket path has a length limit (104 bytes on macOS).
  const root = await mkdtemp(join(tmpdir(), 'hyper-pse-'))
  state.root = root
  state.liveFolder = join(root, 'run')
  await mkdir(state.liveFolder)
  state.liveSocket = join(root, 'bus')
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(state.liveSocket, () => resolve())
  })
  state.server = server
})

afterAll(async () => {
  const server = state.server
  if (server !== null) {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  if (state.root !== '') await rm(state.root, { recursive: true, force: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

// This process's own environment only: the user's login shell is not read.
const ownEnvironment = (values: Record<string, string>): void => {
  vi.spyOn(loginShellEnvironment, 'isOn').mockReturnValue(false)
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value)
}

// A live value is how a vendor reaches the user's keyring.
test.skipIf(windows).each(vendors)(
  '$vendor is given a live bus address and runtime folder',
  ({ environment }) => {
    ownEnvironment({
      [bus]: `unix:path=${state.liveSocket}`,
      [runtime]: state.liveFolder
    })
    const env = environment()
    expect(env[bus]).toBe(`unix:path=${state.liveSocket}`)
    expect(env[runtime]).toBe(state.liveFolder)
  }
)
