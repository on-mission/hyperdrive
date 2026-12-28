import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import { createAntigravityServices } from '../antigravity/services.js'
import { createClaudeServices } from '../claude/services.js'
import { createCodexServices } from '../codex/services.js'
import { createCursorServices } from '../cursor/services.js'
import { createGrokServices } from '../grok-cli/services.js'
import { builtInProviders } from '../registry.js'
import type { ResolvedProviderSetup } from '../setup.js'

// The company each provider names to the user. A wrong value is a wrong
// claim about who makes the tool, and nothing else checks it.

// `settleSetup` is what `hyper install` and `hyper setup` call before the
// user consents. It may run only what the install offer depends on: it
// never signs in, writes, reaches the network, or starts a long-lived
// process. The vendor tools on PATH are the boundary, so each is a scratch
// stub that records its argv and the DISABLE_AUTOUPDATER it was given, and
// answers like the real tool, signed out.

type Call = { tool: string; argv: string[]; disableAutoupdater: string }

const unset = '(unset)'
const separator = '\u001f'

// Each tool's `--version` line, in the shape its provider reads, inside the
// supported range; and what it says to anything else, signed out.
const stubs: Record<string, { version: string; otherwise: string }> = {
  claude: {
    version: 'echo "2.1.337 (Claude Code)"',
    otherwise: `[ "$1" = auth ] && { echo '{"loggedIn":false}'; exit 1; }; exit 2`
  },
  codex: {
    version: 'echo "codex-cli 0.174.0"',
    otherwise: `[ "$1" = login ] && { echo 'Not logged in'; exit 1; }; exit 2`
  },
  grok: {
    version: 'echo "grok 1.0.112"',
    otherwise: `[ "$1" = models ] && { echo 'You are not authenticated.'; exit 0; }; exit 2`
  },
  agy: { version: 'echo "1.5.22"', otherwise: 'exit 2' },
  'cursor-agent': { version: 'echo "2026.01.09-6f2b1c4"', otherwise: 'exit 2' }
}

const writeStub = async (
  bin: string,
  log: string,
  tool: string,
  version: string
): Promise<void> => {
  const stub = stubs[tool]
  if (stub === undefined) throw new Error(`No stub for ${tool}.`)
  const path = join(bin, tool)
  await writeFile(
    path,
    [
      '#!/bin/sh',
      `{ printf '%s${separator}%s' '${tool}' "\${DISABLE_AUTOUPDATER-${unset}}"`,
      `  for arg in "$@"; do printf '${separator}%s' "$arg"; done`,
      `  printf '\\n'; } >> '${log}'`,
      `if [ "$1" = --version ]; then ${version}; exit 0; fi`,
      stub.otherwise,
      ''
    ].join('\n')
  )
  await chmod(path, 0o755)
}

const readCalls = async (log: string): Promise<Call[]> => {
  const text = await readFile(log, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => {
      const [tool = '', disableAutoupdater = '', ...argv] =
        line.split(separator)
      return { tool, argv, disableAutoupdater }
    })
}

type Scratch = { root: string; data: string; log: string }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const scratch = async (
  input: { claudeVersion?: string } = {}
): Promise<Scratch> => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-settle-setup-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  await mkdir(bin)
  await mkdir(home)
  const log = join(root, 'calls.log')
  for (const tool of Object.keys(stubs)) {
    const version =
      tool === 'claude' && input.claudeVersion !== undefined
        ? `echo "${input.claudeVersion} (Claude Code)"`
        : (stubs[tool]?.version ?? '')
    await writeStub(bin, log, tool, version)
  }
  // Only the stubs and the shell they need; every vendor home is scratch.
  vi.stubEnv('PATH', `${bin}:/usr/bin:/bin`)
  vi.stubEnv('HOME', home)
  vi.stubEnv('CODEX_HOME', join(home, '.codex'))
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'))
  vi.stubEnv('XDG_DATA_HOME', join(home, '.local', 'share'))
  vi.stubEnv('DISABLE_AUTOUPDATER', undefined)
  return { root, data: join(root, 'data'), log }
}

const open = (
  id: string,
  at: Scratch
): {
  setup: ResolvedProviderSetup
  settleSetup(): Promise<ResolvedProviderSetup>
} => {
  if (id === 'claude') {
    const services = createClaudeServices({
      clientName: 'test',
      dataDirectory: at.data
    })
    onTestFinished(() => services.close())
    return services
  }
  if (id === 'codex') {
    const services = createCodexServices({
      clientName: 'test',
      dataDirectory: at.data
    })
    onTestFinished(() => services.close())
    return services
  }
  if (id === 'grok-cli') {
    const services = createGrokServices({
      clientName: 'test',
      dataDirectory: at.data
    })
    onTestFinished(() => services.stopEverything())
    return {
      get setup() {
        return services.setup
      },
      settleSetup: async () => services.setup
    }
  }
  if (id === 'cursor') {
    const services = createCursorServices(
      {
        clientName: 'test',
        dataDirectory: at.data
      },
      process.execPath
    )
    onTestFinished(() => services.close())
    return services
  }
  if (id === 'antigravity') {
    const services = createAntigravityServices({
      clientName: 'test',
      dataDirectory: at.data
    })
    onTestFinished(() => services.close())
    return services
  }
  throw new Error(`No provider ${id}.`)
}

// The files the Claude provider's `sdkInstalled` checks, under its data folder.

// Settling an offer does not start a vendor program.
const settles: Record<string, readonly Call[]> = {
  claude: [],
  codex: [],
  'grok-cli': [],
  antigravity: [],
  cursor: []
}

describe('settleSetup', () => {
  test.each(
    builtInProviders.map(entry => [entry.id] as const)
  )('%s runs only what its offer depends on, and returns its setup', async id => {
    const at = await scratch()
    const provider = open(id, at)
    const settled = await provider.settleSetup()
    expect(await readCalls(at.log)).toEqual(settles[id])
    expect(settled).toEqual(provider.setup)
  })

  // Every `hyper` run is a fresh process, so its one settle reads the version.

  // With the SDK present the offer no longer turns on the version, so nothing
  // runs. A settle that reads the status instead runs `auth status` here,
  // because only a present SDK lets the status read go past the version.
})

test('built-in setup describes unavailable lanes without unusable steps', () => {
  for (const provider of builtInProviders) {
    for (const lane of provider.setup.signIn.lanes) {
      if (lane.start.startable) continue
      const message =
        lane.kind === 'api-key'
          ? 'Hyper supports subscriptions only for now. API keys are coming soon.'
          : 'Not supported by Hyper yet.'
      expect(lane.start.reason).toBe(message)
      expect(lane.steps).toEqual([{ kind: 'configure', text: message }])
      expect(lane.inputs).toEqual([])
    }
  }
})

test('Grok offers its pinned macOS installer and Codex discloses profile changes', () => {
  const grok = builtInProviders.find(provider => provider.id === 'grok-cli')
  const codex = builtInProviders.find(provider => provider.id === 'codex')
  expect(grok?.setup.install.methods.macos?.command).toBe(
    'curl -fsSL https://x.ai/cli/install.sh | bash -s 1.0.116'
  )
  expect(grok?.setup.install.methods.linux?.command).toBe(
    grok?.setup.install.methods.macos?.command
  )
  expect(grok?.setup.install.methods.linux?.changes).toEqual([
    'puts grok on PATH; the vendor does not document which files'
  ])
  const device = grok?.setup.signIn.lanes.find(lane => lane.id === 'device')
  expect(device?.id).toBe('device')
  expect(device?.kind).toBe('device-code')
  expect(device?.start).toEqual({ startable: true })
  expect(device?.label).toBe('Browser or code')
  expect(device?.steps[0]?.text).toContain('open a browser')
  expect(device?.steps[0]?.text).toContain('a code')
  expect(grok?.setup.install.notOffered).toBeUndefined()
  expect(codex?.setup.install.methods.macos?.changes).toContain(
    'may update a shell profile to add ~/.local/bin to PATH'
  )
})
