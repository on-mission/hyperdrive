import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { FakeKeeper, incarnation, stdio } from '../../test/fake-keeper.js'
import { fakeProvider, fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import { testTempRoot } from '../../test/temp-root.js'
import { createKeeperHost } from '../host.js'
import { DurableSessionStore } from '../session-store.js'

const connectKeeper = vi.hoisted(() => vi.fn())
vi.mock('../../keeper/client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../keeper/client.js')>()),
  connectKeeper,
  spawnKeeper: vi.fn()
}))

test('a stuck attach leaves ready sessions usable, failed sessions retryable and detach cancellable', async () => {
  const directory = await mkdtemp(join(testTempRoot(), 'hha-'))
  const bundle = fakeProvider()
  bundle.agent.driver.encode = () => [
    { connection: stdio, bytes: Buffer.from('input') }
  ]
  const provider = bundle
  const keepers = new Map<string, FakeKeeper>()
  for (const name of ['a-stuck', 'b-healthy', 'c-retry']) {
    keepers.set(name, new FakeKeeper())
    DurableSessionStore.create(
      join(directory, 'sessions', name),
      fixtureDefinition(
        name as SessionId,
        incarnation,
        { folder: directory },
        { tools: [], hash: 'none' }
      )
    ).close()
  }
  const retryStarted = Promise.withResolvers<void>()
  const failFirstAttempt = Promise.withResolvers<void>()
  const originalError = new Error('Temporary attach failure.')
  let retryAvailable = false
  connectKeeper.mockImplementation(
    async (path: string, signal: AbortSignal) => {
      const name = basename(path)
      if (name === 'a-stuck') {
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true
          })
        })
      }
      if (name === 'c-retry' && !retryAvailable) {
        retryStarted.resolve()
        await failFirstAttempt.promise
        throw originalError
      }
      return { ...keepers.get(name)!.connect(), close() {} }
    }
  )
  const ready = vi.fn()
  const host = createKeeperHost({
    directory,
    socketRoot: directory,
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    providers: [provider],
    onLive: ready
  })
  try {
    const attaching = host.attach({ lockTimeoutMs: 100 })
    await vi.waitFor(() =>
      expect(ready).toHaveBeenCalledWith('b-healthy', null)
    )
    expect(ready.mock.calls.map(([id]) => id)).not.toContain('a-stuck')
    await expect(
      host.send({
        sessionId: 'b-healthy' as SessionId,
        id: 'healthy',
        command: { type: 'prompt', text: 'works' }
      })
    ).resolves.toMatchObject({ delivery: 'queued' })
    await retryStarted.promise
    const firstAttempt = host.retrySession({
      sessionId: 'c-retry' as SessionId
    })
    failFirstAttempt.resolve()
    const firstResult = await firstAttempt
    expect(firstResult.failed.map(({ sessionId }) => sessionId)).toEqual([
      'c-retry'
    ])
    expect(firstResult.failed[0]?.error).toBe(originalError)
    expect(firstResult.failed[0]?.provider).toBe(provider.id)
    retryAvailable = true
    const retried = await host.retrySession({
      sessionId: 'c-retry' as SessionId
    })
    expect(retried.attached).toEqual(['c-retry'])
    expect(ready.mock.calls.map(([id]) => id)).toEqual(['b-healthy', 'c-retry'])
    await expect(host.release()).resolves.toBeUndefined()
    const result = await attaching
    expect(result.attached).toEqual(['b-healthy'])
    expect(result.failed.map(({ sessionId }) => sessionId)).toEqual([
      'a-stuck',
      'c-retry'
    ])
    expect(
      keepers.get('b-healthy')?.calls.filter(call => call.type === 'write')
    ).toHaveLength(1)
  } finally {
    failFirstAttempt.resolve()
    await host.release().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
})

test('an agent message to a ready session is delivered once while another session attaches', async () => {
  const directory = await mkdtemp(join(testTempRoot(), 'hha-agent-'))
  const provider = fakeProvider()
  provider.agent.driver.encode = () => [
    { connection: stdio, bytes: Buffer.from('agent input') }
  ]
  const keepers = new Map<string, FakeKeeper>()
  for (const name of ['a-stuck', 'b-healthy']) {
    keepers.set(name, new FakeKeeper())
    DurableSessionStore.create(
      join(directory, 'sessions', name),
      fixtureDefinition(
        name as SessionId,
        incarnation,
        { folder: directory },
        { tools: [], hash: 'none' }
      )
    ).close()
  }
  const releaseStuck = Promise.withResolvers<void>()
  connectKeeper.mockImplementation(async (path: string) => {
    const name = basename(path)
    if (name === 'a-stuck') await releaseStuck.promise
    return { ...keepers.get(name)!.connect(), close() {} }
  })
  const ready = vi.fn()
  const host = createKeeperHost({
    directory,
    socketRoot: directory,
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    providers: [provider],
    onLive: ready
  })
  try {
    const attaching = host.attach({ lockTimeoutMs: 100 })
    await vi.waitFor(() =>
      expect(ready).toHaveBeenCalledWith('b-healthy', null)
    )
    const result = await host.send({
      sessionId: 'b-healthy' as SessionId,
      id: 'agent-message',
      command: { type: 'prompt', text: 'works' },
      queued: true
    })
    expect(result).toMatchObject({ delivery: 'queued' })
    releaseStuck.resolve()
    await attaching
    expect(
      keepers.get('b-healthy')?.calls.filter(call => call.type === 'write')
    ).toHaveLength(1)
  } finally {
    releaseStuck.resolve()
    await host.release().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
})

test('a thrown store-open error is reported by identity during manager attach', async () => {
  const directory = await mkdtemp(join(testTempRoot(), 'hha-error-'))
  const sessionDirectory = join(directory, 'sessions', 'broken')
  await mkdir(sessionDirectory, { recursive: true })
  await writeFile(join(sessionDirectory, 'session.sqlite'), '')
  const originalError = new Error('store-open fixture')
  const spy = vi.spyOn(DurableSessionStore, 'open').mockImplementation(() => {
    throw originalError
  })
  const report = vi.fn(
    (_diagnostic: import('../../manager/public.js').Diagnostic) =>
      rmSync(sessionDirectory, { recursive: true, force: true })
  )
  try {
    const manager = await createTestSessionManager({
      dataDirectory: directory,
      socketRoot: directory,
      keeperBinary: 'unused',
      providers: [],
      report
    })
    try {
      const diagnostic = report.mock.calls.find(
        ([value]) => value.sessionId === 'broken'
      )?.[0]
      expect(diagnostic).toMatchObject({
        message:
          "This session's saved data could not be opened: store-open fixture",
        sessionId: 'broken'
      })
      expect(diagnostic?.error).toBe(originalError)
      expect(diagnostic).not.toHaveProperty('provider')
    } finally {
      await manager.close()
    }
  } finally {
    spy.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})
