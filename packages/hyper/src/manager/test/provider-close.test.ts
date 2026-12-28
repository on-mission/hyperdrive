import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager } from '../../index.js'
import { fakeProvider } from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')

test.skipIf(binary === null)(
  'detach and close release every provider once per manager',
  async () => {
    if (binary === null) throw new Error('Keeper is unavailable.')
    const dataDirectory = await mkdtemp(
      join(testTempRoot(), 'hyper-provider-close-')
    )
    const close = vi.fn(async () => {})
    const originalError = new Error('Provider fixture failed to close.')
    const failure = vi.fn(async () => {
      throw originalError
    })
    const read = vi.fn(async () => {
      throw new Error('Fixture service reached.')
    })
    const reusable = { ...fakeProvider(), close, setup: { read } }
    const providers = [
      { ...fakeProvider(), id: 'broken', close: failure },
      reusable
    ]
    const report = vi.fn()
    const options = { dataDirectory, keeperBinary: binary, providers, report }
    const first = await createSessionManager(options)
    try {
      await first.detach()
      await first.close()
      expect(close).toHaveBeenCalledTimes(1)
      expect(failure).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledWith({
        message: 'Provider close failed: Provider fixture failed to close.',
        provider: 'broken',
        error: originalError
      })

      const second = await createSessionManager(options)
      try {
        await expect(second.setup({ providerId: reusable.id })).rejects.toThrow(
          'Fixture service reached.'
        )
      } finally {
        await second.close()
        await second.close()
      }
      expect(read).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledTimes(2)
      expect(failure).toHaveBeenCalledTimes(2)
    } finally {
      await first.close()
      await rm(dataDirectory, { recursive: true, force: true })
    }
  }
)

test.skipIf(binary === null).each(['close', 'detach'])(
  'a host process exits after %s releases its provider service child',
  async method => {
    if (binary === null) throw new Error('Keeper is unavailable.')
    const directory = await mkdtemp(
      join(testTempRoot(), 'hyper-provider-child-')
    )
    const fixture = fileURLToPath(
      new URL('./provider-close.fixture.ts', import.meta.url)
    )
    const host = fork(fixture, [directory, binary, method], {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    })
    let diagnostic = ''
    const children: number[] = []
    host.stderr?.setEncoding('utf8').on('data', data => {
      diagnostic += data
    })
    host.on('message', (message: { pid: number }) => children.push(message.pid))
    const deadline = setTimeout(() => host.kill('SIGKILL'), 7_000)
    try {
      const exit = await once(host, 'close')
      expect(exit, diagnostic).toEqual([0, null])
      expect(new Set(children).size).toBe(2)
      for (const pid of children)
        expect(() => process.kill(pid, 0)).toThrow(
          expect.objectContaining({ code: 'ESRCH' })
        )
    } finally {
      clearTimeout(deadline)
      for (const pid of children) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {}
      }
      await rm(directory, { recursive: true, force: true })
    }
  },
  10_000
)
