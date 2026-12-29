import { mkdirSync, rmSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import type * as Platform from '../../../platform/index.js'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { hostShapedStart } from '../../../test/process-start-fixtures.js'
import { statusOf } from '../../../test/provider-account.js'
import {
  installSdk,
  loadClaudeSdk,
  sdkDirectory,
  sdkEntry,
  sdkInstalled,
  sdkVersion
} from '../sdk-install.js'
import { createClaudeServices } from '../services.js'

// The install lock's two host reads. `claimInstall` names its owner by
// `readProcessStart`, which on macOS runs `/bin/ps`; and it keeps the lock
// under `userStateDirectory`, which on macOS is the real home folder. A test
// that fakes macOS for the install offer must not run either for real.
const identity = vi.hoisted(() => ({ reads: [] as number[] }))

vi.mock('../../../platform/index.js', async importOriginal => {
  const original = await importOriginal<typeof Platform>()
  return {
    ...original,
    readProcessStart: async (
      pid: number
    ): Promise<Platform.ProcessStartRead> => {
      identity.reads.push(pid)
      return { status: 'running', start: hostShapedStart() }
    },
    userStateDirectory: () => join(inject('hyperStateHome'), 'hyper')
  }
})

const roots: string[] = []

beforeEach(() => {
  identity.reads.length = 0
})

// Hyper offers an install on macOS only, so a test of the provider's own
// install offer runs as macOS. Nothing else in this file depends on the OS.
const asMacos = (): void => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  }
})

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const copyInstalledSdk = async (providerDir: string): Promise<void> => {
  const source = dirname(
    createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')
  )
  const target = dirname(sdkEntry(providerDir))
  await mkdir(dirname(target), { recursive: true })
  await cp(source, target, { recursive: true, dereference: true })
  await writeFile(join(sdkDirectory(providerDir), 'complete'), sdkVersion)
}

const tarHeader = (name: string, type = 48, size = 0): Buffer => {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'utf8')
  header.write('0000000\0', 108, 8, 'utf8')
  header.write('0000000\0', 116, 8, 'utf8')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
  header.write('00000000000\0', 136, 12, 'utf8')
  header.fill(0x20, 148, 156)
  header[156] = type
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8')
  return header
}

describe('claude sdk-install', () => {
  it('reads a tarball larger than 16 MiB before checking integrity', async () => {
    const providerDir = await makeTempDir('claude-sdk-large-')
    const bytes = Buffer.alloc(16 * 1024 * 1024 + 1)
    const download: typeof fetch = async () =>
      new Response(bytes, {
        headers: { 'content-length': String(bytes.length) }
      })
    await expect(
      installSdk(
        providerDir,
        download
      )({
        signal: new AbortController().signal,
        progress: () => undefined
      })
    ).rejects.toThrow('SDK package integrity mismatch.')
  })

  it('reports progress, rejects integrity mismatch, and respects cancellation in installSdk', async () => {
    const providerDir = await makeTempDir('claude-sdk-install-')
    const lines: string[] = []
    const badFetch: typeof fetch = async url => {
      expect(String(url)).toBe(
        `https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-${sdkVersion}.tgz`
      )
      return new Response(Buffer.from('tampered'))
    }
    await expect(
      installSdk(
        providerDir,
        badFetch
      )({
        signal: new AbortController().signal,
        progress: line => lines.push(line)
      })
    ).rejects.toThrow('SDK package integrity mismatch.')
    expect(lines).toEqual([
      `Downloading @anthropic-ai/claude-agent-sdk@${sdkVersion}`
    ])
    expect(sdkInstalled(providerDir)).toBe(false)

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(
      installSdk(
        providerDir,
        badFetch
      )({
        signal: aborted.signal,
        progress: () => undefined
      })
    ).rejects.toThrow('cancelled')
  })

  it('loads real query, forkSession, and createSdkMcpServer from an isolated SDK directory', async () => {
    const providerDir = await makeTempDir('claude-sdk-load-')
    await copyInstalledSdk(providerDir)

    const sdk = await loadClaudeSdk(providerDir)
    expect(typeof sdk.query).toBe('function')
    expect(typeof sdk.forkSession).toBe('function')
    expect(typeof sdk.createSdkMcpServer).toBe('function')
    const server = sdk.createSdkMcpServer({ name: 'test-server', tools: [] })
    expect(server.type).toBe('sdk')
    expect(server.name).toBe('test-server')
  })

  it('reports not-installed when CLI is ready but SDK is missing, and blocks catalogue/limits until installed', async () => {
    asMacos()
    const root = await makeTempDir('claude-provider-sdk-')
    const binDir = join(root, 'bin')
    const dataDirectory = join(root, 'data')
    mkdirSync(binDir, { recursive: true })
    const fakeClaude = nodeStandIn(join(binDir, 'claude'), {
      source: `
        const [command, subcommand] = process.argv.slice(2)
        if (command === '--version') console.log('2.1.337 (Claude Code)')
        if (command === 'auth' && subcommand === 'status') {
          console.log(JSON.stringify({ loggedIn: false }))
          process.exitCode = 1
        }
      `
    })

    const provider = createClaudeServices({
      clientName: 'test',
      executable: fakeClaude,
      dataDirectory
    })
    try {
      expect(await statusOf(provider.account)).toEqual({
        status: 'not-installed'
      })
      // The same without a data folder, where Hyper has no SDK to run.
      const noFolder = createClaudeServices({
        clientName: 'test',
        executable: fakeClaude
      })
      expect(await statusOf(noFolder.account)).toEqual({
        status: 'not-installed'
      })
      await noFolder.close()
      await expect(
        provider.models.catalogue({ signal: new AbortController().signal })
      ).rejects.toMatchObject({
        kind: 'not-installed',
        message: 'Claude Agent SDK is not installed.'
      })
      const limits = provider.account.limits
      expect(limits).toBeDefined()
      if (limits === undefined) throw new Error('Expected limits')
      await expect(limits(new AbortController().signal)).resolves.toEqual({
        kind: 'not-installed'
      })

      // Calling install() when CLI is already present & supported picks the
      // in-process SDK-only installer (never the shell curl | bash script).
      const controller = new AbortController()
      const start = await provider.install({ signal: controller.signal })
      expect(start.outcome).toBe('started')
      if (start.outcome !== 'started') throw new Error('Expected started')
      expect(start.run.command.method).toMatchObject({
        kind: 'in-process',
        command: 'Install Claude Agent SDK'
      })
      // The run took the install lock in this process's name.
      expect(identity.reads).toEqual([process.pid])
      await start.run.cancel()
      await start.run.result

      // Once SDK is present on disk, status transitions to not-signed-in.
      const providerDir = join(dataDirectory, 'providers', 'claude')
      await copyInstalledSdk(providerDir)

      expect(await statusOf(provider.account)).toMatchObject({
        status: 'not-signed-in',
        version: expect.any(String)
      })
    } finally {
      await provider.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
