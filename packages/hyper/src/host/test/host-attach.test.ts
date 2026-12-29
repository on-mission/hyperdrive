import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { serialize } from 'node:v8'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../test/fake-keeper.js'
import { fakeProvider, fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import { testTempRoot } from '../../test/temp-root.js'
import { createSessionFiles } from '../files/session-files.js'
import { createKeeperHost } from '../host.js'
import { acquireHostLock } from '../host-lock.js'
import {
  DurableSessionStore,
  type ReplacementPlan,
  sessionStoreVersion
} from '../session-store.js'
import * as migrations from '../store-migrations/stores.js'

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

const savedCandidate = async (
  withArchive = false,
  takeoverVersion?: number
) => {
  const directory = await mkdtemp(join(testTempRoot(), 'hha-candidate-'))
  const id = 'saved-candidate' as SessionId
  const files = createSessionFiles({
    sessionsRoot: join(directory, 'sessions')
  })
  const source = 'source' as Incarnation
  const definition = (idForStore: Incarnation) =>
    fixtureDefinition(
      id,
      idForStore,
      { folder: directory },
      { tools: [], hash: 'none' }
    )
  const storePlan = (
    from: Incarnation,
    to: Incarnation,
    step: 'committed' | 'candidate-spawned'
  ): ReplacementPlan => ({
    input: {
      operationId: to,
      sessionId: id,
      expected: { incarnation: from, historyRevision: 0 },
      mode: { kind: 'fresh' },
      historyChange: null
    },
    definition: definition(to),
    step,
    result: { from, to, status: 'confirmed' }
  })
  const index = DurableSessionStore.create(files.root(id), definition(source))
  const active = 'active' as Incarnation
  const retired = 'retired' as Incarnation
  try {
    index.markStopped()
    if (withArchive) {
      for (const [i, [from, to]] of (
        [
          [source, retired],
          [retired, active]
        ] as const
      ).entries()) {
        const store = DurableSessionStore.create(
          files.incarnation(id, to),
          definition(to)
        )
        store.markStopped()
        store.close()
        files.promoteReplacement(
          index,
          storePlan(from, to, 'committed'),
          i + 1,
          false
        )
      }
    }
    index.saveReplacement(
      storePlan(withArchive ? active : source, incarnation, 'candidate-spawned')
    )
  } finally {
    index.close()
  }
  const candidate = files.incarnation(id, incarnation)
  DurableSessionStore.create(candidate, {
    ...definition(incarnation),
    ...(takeoverVersion === undefined ? {} : { takeoverVersion })
  }).close()
  return {
    directory,
    id,
    candidate,
    retired: files.incarnation(id, retired),
    host: createKeeperHost({
      directory,
      socketRoot: directory,
      keeperBinary: 'unused',
      nodeBinary: process.execPath,
      providers: [fakeProvider()]
    })
  }
}

test('versions in use reads an old running candidate before takeover without migrating it', async () => {
  const { directory, candidate, host } = await savedCandidate(false, 17)
  const file = join(candidate, 'session.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.prepare('UPDATE state SET value = ?').run(
      serialize({ savedSeq: null, settled: [{ bodyVersion: 7 }] })
    )
    db.exec('PRAGMA user_version = 14')
  } finally {
    db.close()
  }
  const keeper = new FakeKeeper().connect()
  const identity = await keeper.identify()
  const close = vi.fn()
  connectKeeper.mockReset()
  connectKeeper.mockImplementation(async (path: string) =>
    path === candidate ? { ...keeper, close } : null
  )
  try {
    const versions = await host.versionsInUse()
    expect(versions.keeperProtocol).toContain(identity.protocolVersion)
    expect(versions.providers['fake']).toEqual({
      takeover: [1, 17],
      body: [1, 7]
    })
    expect(close).toHaveBeenCalledOnce()
    const saved = new DatabaseSync(file, { readOnly: true })
    try {
      expect(saved.prepare('PRAGMA user_version').get()).toMatchObject({
        user_version: 14
      })
    } finally {
      saved.close()
    }
  } finally {
    connectKeeper.mockReset()
    await rm(directory, { recursive: true, force: true })
  }
})

test.each([
  false,
  true
])('replacement recovery prepares an old candidate without abandoning it (broken: %s)', async broken => {
  const { directory, id, candidate, host } = await savedCandidate()
  const file = join(candidate, 'session.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA user_version = 14')
    if (broken) db.exec('DELETE FROM bindings')
  } finally {
    db.close()
  }
  const version = () => {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      return db.prepare('PRAGMA user_version').get()?.['user_version']
    } finally {
      db.close()
    }
  }
  const keeper = new FakeKeeper()
  connectKeeper.mockReset()
  connectKeeper.mockImplementation(async (path: string) => {
    if (path !== candidate) return null
    expect(version()).toBe(sessionStoreVersion)
    return { ...keeper.connect(), close() {} }
  })
  const input = { sessionId: id, operationId: incarnation }
  try {
    expect(await host.attach({ lockTimeoutMs: 100 })).toMatchObject({
      restarting: [{ sessionId: id, step: 'new-spawned' }]
    })
    expect(version()).toBe(14)
    if (broken) {
      await expect(
        host.continueConversationReplacement(input)
      ).rejects.toMatchObject({
        kind: 'store-migration-failed'
      })
      expect(version()).toBe(14)
      expect(
        connectKeeper.mock.calls.some(([path]) => path === candidate)
      ).toBe(false)
      const plan = host.getConversationReplacement(input)
      expect(plan?.step).toBe('candidate-spawned')
      expect(plan?.refusal).toBeUndefined()
    } else {
      await expect(
        host.continueConversationReplacement(input)
      ).resolves.toMatchObject({
        status: 'confirmed',
        to: incarnation
      })
      expect(version()).toBe(sessionStoreVersion)
      expect(host.getConversationReplacement(input)?.step).toBe('committed')
    }
  } finally {
    await host.release()
    connectKeeper.mockReset()
    await rm(directory, { recursive: true, force: true })
  }
})

test('release holds the folder lease until the migration started by replacement recovery settles', async () => {
  const { directory, id, retired, host } = await savedCandidate(true)
  const db = new DatabaseSync(join(retired, 'session.sqlite'))
  try {
    db.exec('PRAGMA user_version = 10')
  } finally {
    db.close()
  }
  connectKeeper.mockReset()
  connectKeeper.mockResolvedValue(null)
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const original = migrations.migrateStoreFile
  const spy = vi
    .spyOn(migrations, 'migrateStoreFile')
    .mockImplementation(async (path, authorize, report) => {
      if (path !== retired) return original(path, authorize, report)
      authorize()
      started.resolve()
      // Model a worker running an atomic transaction. It cannot be cancelled
      // while it owns that transaction and has to be joined on release.
      await finish.promise
    })
  let releasing: Promise<void> | undefined
  try {
    await host.attach({ lockTimeoutMs: 100 })
    const result = host.continueConversationReplacement({
      sessionId: id,
      operationId: incarnation
    })
    const settled = result.then(
      value => ({ value }),
      error => ({ error })
    )
    await Promise.race([
      started.promise,
      settled.then(() => {
        throw Error('replacement exited before reaching the archived store')
      })
    ])
    releasing = host.release()
    await setImmediate()
    const unavailable = await acquireHostLock(directory, 0)
    if ('lock' in unavailable) unavailable.lock.release()
    expect(unavailable).toHaveProperty('heldBy')
    finish.resolve()
    expect(await settled).toMatchObject({ error: { kind: 'cancelled' } })
    await releasing
    const available = await acquireHostLock(directory, 0)
    if ('lock' in available) available.lock.release()
    expect(available).toHaveProperty('lock')
  } finally {
    finish.resolve()
    if (releasing === undefined) await host.release()
    else await releasing
    spy.mockRestore()
    connectKeeper.mockReset()
    await rm(directory, { recursive: true, force: true })
  }
})
