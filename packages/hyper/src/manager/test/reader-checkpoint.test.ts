import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { serialize } from 'node:v8'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createSharedProjection, makeEntry } from '../../events/projection.js'
import { readerCacheVersion } from '../../events/reader-cache.js'
import type { PublicEntry, SharedEntry } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'
import * as keeperHost from '../../host/host.js'
import { DurableSessionStore } from '../../host/session-store.js'
import * as slices from '../../host/time-slice.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'

const change = (id: string, fields: object, at: number): JsonValue =>
  makeEntry(sessionId, fields, id, at) as JsonValue

test.each([
  'catch-up',
  'failed catch-up during detach'
] as const)('a queued reader checkpoint keeps the projection paired with its cursor: %s', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-reader-checkpoint-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'sessions', sessionId)
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  store.appendHistory('seed', [
    change('seed', { type: 'notice', message: 'seed' }, 1)
  ])
  store.close()

  const create = keeperHost.createKeeperHost
  let host!: ReturnType<typeof create>
  let notify!: () => void
  const watchHost = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      host = create(options)
      notify = () =>
        options.onCommit?.(
          sessionId,
          {
            savedSeq: 0,
            activeTurnId: null,
            resume: undefined,
            display: [],
            raw: [],
            ends: []
          },
          true
        )
      return host
    })
  onTestFinished(() => watchHost.mockRestore())
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: 'unused',
    providers: []
  })
  const paused = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const read = vi.spyOn(slices, 'foregroundRead')
  let stop: (() => void) | undefined
  try {
    const view = host.historySnapshot(sessionId)
    const project = createSharedProjection(sessionId)
    let anchor: SharedEntry | undefined
    for (const entries of host.historyPages(view))
      anchor = project({ ...view, entries }, false).at(-1) ?? anchor
    if (anchor === undefined) throw Error('Missing fixture checkpoint anchor')
    host.writeReaderCache(sessionId, {
      version: readerCacheVersion,
      sessionId,
      tail: view.tail,
      anchor,
      projection: project.checkpoint(),
      epoch: view.epoch
    })
    // Keep the subscriber drain from consuming the one-shot paging gate.
    stop = await manager.subscribe(
      { sessionId, after: null, types: ['text.completed'] },
      () => {}
    )
    const initial = host.readReaderCache(sessionId)
    expect(initial?.anchor.id).toBe('seed')

    const append = (operationId: string, entries: JsonValue[]) => {
      host.appendHistory({ sessionId, operationId, entries })
      notify()
    }
    append('completion', [
      change(
        'completion',
        { type: 'turn.completed', turnId: 'turn', outcome: 'completed' },
        2
      )
    ])
    // The completion's publish runs in a microtask and queues the save as
    // an immediate. Start a backlog catch-up before giving it that turn.
    await Promise.resolve()
    const pause = async () => {
      paused.resolve()
      await proceed.promise
    }
    read.mockImplementationOnce(() => ({
      turn: pause,
      slice: pause,
      away: () => () => {}
    }))
    append('backlog', [
      change(
        'compact-start',
        {
          type: 'compaction.started',
          turnId: null,
          attemptId: 'compact'
        },
        3
      ),
      change(
        'compact-finish',
        {
          type: 'compaction.finished',
          turnId: null,
          attemptId: 'compact',
          outcome: 'completed',
          message: null
        },
        4
      ),
      ...Array.from({ length: 129 }, (_, index) =>
        change(`backlog-${index}`, { type: 'notice', message: 'backlog' }, 5)
      )
    ])
    await paused.promise

    if (scenario === 'failed catch-up during detach') {
      const detach = manager.detach()
      proceed.reject(
        new Error('fixture: catch-up interrupted after its first page')
      )
      await detach
      expect(host.readReaderCache(sessionId)).toEqual(initial)
      return
    }

    // The first page already folded the compaction completion. An
    // immediate still must leave the earlier checkpoint alone.
    await setImmediate()
    const suffix: PublicEntry[] = []
    await manager.read({ sessionId, after: 'completion' }, entry => {
      suffix.push(entry)
    })
    expect(suffix).toContainEqual(
      expect.objectContaining({
        type: 'compaction.finished',
        id: 'compact-finish'
      })
    )
    expect(host.readReaderCache(sessionId)).toEqual(initial)
    proceed.resolve()
    const tail = host.historySnapshot(sessionId).tail
    await vi.waitFor(() => {
      expect(host.readReaderCache(sessionId)).toMatchObject({
        tail,
        anchor: { id: 'backlog-128' }
      })
    })

    const full: PublicEntry[] = []
    await manager.read({ sessionId }, entry => {
      full.push(entry)
    })
    const completion = full.findIndex(entry => entry.id === 'completion')
    expect(completion).toBeGreaterThanOrEqual(0)
    expect(suffix).toEqual(full.slice(completion + 1))

    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.prepare('UPDATE reader_cache_v2 SET value = ? WHERE id = 1').run(
        serialize({ ...host.readReaderCache(sessionId), version: 2 })
      )
    } finally {
      db.close()
    }
    expect(host.readReaderCache(sessionId)).toBeUndefined()
  } finally {
    proceed.resolve()
    stop?.()
    read.mockRestore()
    await manager.close()
  }
})
