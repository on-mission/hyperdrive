import { fork } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, inject, test } from 'vitest'
import { leaseKeeper } from '../test/keeper-lease.mjs'
import { testTempRoot } from '../test/temp-root.js'

const keeperBinary = inject('hyperKeeperBinary')
const checkout = resolve(process.cwd(), '../..')
const host = join(checkout, 'packages/hyper/src/standard/cross-build/host.mjs')

async function side(
  root: string,
  binary: string,
  provider: string,
  which: string,
  mode: string,
  scenario: string
) {
  return new Promise<void>((resolveSide, reject) => {
    const child = fork(
      host,
      [checkout, root, provider, which, mode, scenario],
      {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env, HYPER_KEEPER_TEST_BINARY: binary }
      }
    )
    let diagnostic = ''
    let killed = false
    child.stdout?.on('data', data => {
      diagnostic += data
    })
    child.stderr?.on('data', data => {
      diagnostic += data
    })
    child.on('message', message => {
      if (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        message.type === 'barrier'
      )
        killed = child.kill('SIGKILL')
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (
        (which === 'a' && mode === 'kill' && killed && signal === 'SIGKILL') ||
        code === 0
      )
        resolveSide()
      else
        reject(
          Error(
            `${provider} ${mode} ${scenario} ${which}: ${code ?? signal}\n${diagnostic}`
          )
        )
    })
  })
}

const cases = ['claude', 'cursor', 'antigravity', 'codex', 'grok-cli'].flatMap(
  provider =>
    ['detach', 'kill'].flatMap(mode =>
      ['tools-replay', 'tools-replay-two', 'tools-replay-resumed'].map(
        scenario => ({ provider, mode, scenario })
      )
    )
)

test.skipIf(keeperBinary === null).each(cases)(
  'first-turn tool replay: $provider $mode $scenario',
  async ({ provider, mode, scenario }) => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-first-tool-replay-'))
    if (keeperBinary === null) throw Error('Keeper is unavailable')
    const lease = await leaseKeeper(keeperBinary)
    try {
      await side(root, lease.binary, provider, 'a', mode, scenario)
      await side(root, lease.binary, provider, 'b', mode, scenario)
      const { pid } = JSON.parse(
        await readFile(join(root, 'prefix.json'), 'utf8')
      ) as { pid: number }
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      await side(root, lease.binary, provider, 'cleanup', mode, scenario).catch(
        () => {}
      )
      await lease.stop()
      await rm(root, { recursive: true, force: true })
    }
  },
  60000
)

test.skipIf(keeperBinary === null).each(['detach', 'kill'])(
  'Claude processes a recorded alpha call after a tool change and %s',
  async mode => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-claude-held-tool-'))
    if (keeperBinary === null) throw Error('Keeper is unavailable')
    const lease = await leaseKeeper(keeperBinary)
    try {
      await side(root, lease.binary, 'claude', 'a', mode, 'tools-replay-held')
      await side(root, lease.binary, 'claude', 'b', mode, 'tools-replay-held')
    } finally {
      await side(
        root,
        lease.binary,
        'claude',
        'cleanup',
        mode,
        'tools-replay-held'
      ).catch(() => {})
      await lease.stop()
      await rm(root, { recursive: true, force: true })
    }
  },
  60000
)

test.skipIf(keeperBinary === null)(
  'Cursor keeps the first prompt tools without a takeover',
  async () => {
    const root = await mkdtemp(
      join(testTempRoot(), 'hyper-first-tool-control-')
    )
    if (keeperBinary === null) throw Error('Keeper is unavailable')
    const lease = await leaseKeeper(keeperBinary)
    try {
      await side(
        root,
        lease.binary,
        'cursor',
        'a',
        'control',
        'tools-replay-control'
      )
    } finally {
      await side(
        root,
        lease.binary,
        'cursor',
        'cleanup',
        'control',
        'tools-replay-control'
      ).catch(() => {})
      await lease.stop()
      await rm(root, { recursive: true, force: true })
    }
  },
  60000
)

test.skipIf(keeperBinary === null)(
  'Codex keeps a same-name app MCP server on start, first-turn takeover and resume',
  async () => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-codex-app-mcp-'))
    if (keeperBinary === null) throw Error('Keeper is unavailable')
    const lease = await leaseKeeper(keeperBinary)
    try {
      await side(root, lease.binary, 'codex', 'a', 'detach', 'codex-collision')
      await side(root, lease.binary, 'codex', 'b', 'detach', 'codex-collision')
    } finally {
      await side(
        root,
        lease.binary,
        'codex',
        'cleanup',
        'detach',
        'codex-collision'
      ).catch(() => {})
      await lease.stop()
      await rm(root, { recursive: true, force: true })
    }
  },
  60000
)
