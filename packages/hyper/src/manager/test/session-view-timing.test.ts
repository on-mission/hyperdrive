import { mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test, vi } from 'vitest'
import { makeEntry } from '../../events/projection.js'
import { sessionViewSchema } from '../../events/session-types.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import { createSessionFiles } from '../../host/files/session-files.js'
import { DurableSessionStore } from '../../host/session-store.js'
import type { Incarnation } from '../../keeper/record.js'
import { incarnation } from '../../test/fake-keeper.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import type { Diagnostic } from '../public.js'

const enumeration = vi.hoisted(() => ({
  onRead: undefined as (() => void) | undefined
}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: (...args: Parameters<typeof actual.readdir>) => {
      enumeration.onRead?.()
      return actual.readdir(...args)
    }
  }
})

const createViewStore = (dataDirectory: string, sessionId: string) => {
  DurableSessionStore.create(join(dataDirectory, 'sessions', sessionId), {
    sessionId: sessionId as SessionId,
    providerId: 'fake',
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  }).close()
}

test('getSession reports one phase breakdown at 100 ms and stays quiet at 99 ms', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-view-timing-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  const sessionId = 'timed-session'
  createViewStore(dataDirectory, sessionId)
  const reports: Diagnostic[] = []
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: base,
    keeperBinary: 'unused',
    providers: [],
    report: diagnostic => reports.push(diagnostic)
  })

  let clock = 0
  let summaryMs = 89
  const historySummary = DurableSessionStore.prototype.historySummary
  const parse = sessionViewSchema.parse.bind(sessionViewSchema)
  const perf = vi.spyOn(performance, 'now').mockImplementation(() => clock)
  const summary = vi
    .spyOn(DurableSessionStore.prototype, 'historySummary')
    .mockImplementation(function (this: DurableSessionStore<JsonValue>) {
      clock += summaryMs
      return historySummary.call(this)
    })
  const parseView = vi
    .spyOn(sessionViewSchema, 'parse')
    .mockImplementation(input => {
      clock += 10
      return parse(input)
    })
  try {
    reports.length = 0
    const fast = await manager.getSession({ sessionId: sessionId as SessionId })
    expect(fast).toMatchObject({ sessionId })
    expect(reports).toEqual([])

    summaryMs = 90
    expect(
      await manager.getSession({ sessionId: sessionId as SessionId })
    ).toEqual(fast)
    expect(reports).toEqual([
      {
        sessionId,
        message:
          'Slow session view: total=100.0ms openActive=0.0ms state=0.0ms snapshotState=0.0ms historySummary=90.0ms pastIncarnations=0.0ms pastStoresOpened=0 savedBindings=0.0ms heldDeferred=0.0ms close=0.0ms sessionViewSchema.parse=10.0ms'
      }
    ])
  } finally {
    parseView.mockRestore()
    summary.mockRestore()
    perf.mockRestore()
    await manager.close()
  }
})

test('listing reports slow formatting without enumerating or opening stores', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-timing-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  for (const id of ['d', 'b', 'a', 'c']) createViewStore(dataDirectory, id)
  const reports: Diagnostic[] = []
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: base,
    keeperBinary: 'unused',
    providers: [],
    report: diagnostic => reports.push(diagnostic)
  })
  const enumerate = vi.fn()
  enumeration.onRead = enumerate
  const open = vi.spyOn(DurableSessionStore, 'open')
  const perf = vi
    .spyOn(performance, 'now')
    .mockReturnValueOnce(0)
    .mockReturnValue(300)
  try {
    reports.length = 0
    expect(
      (await manager.listSessions()).map(session => session.sessionId)
    ).toEqual(['a', 'b', 'c', 'd'])
    expect(reports).toEqual([
      { message: 'Slow session list: total=300.0ms sessions=4' }
    ])
    expect(open).not.toHaveBeenCalled()
    expect(enumerate).not.toHaveBeenCalled()
  } finally {
    enumeration.onRead = undefined
    open.mockRestore()
    perf.mockRestore()
    await manager.close()
  }
})

test('idle, active and held session views skip full state and history positions', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-view-only-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  const openManager = () =>
    createTestSessionManager({
      dataDirectory,
      socketRoot: base,
      keeperBinary: 'unused',
      providers: []
    })
  const manager = await openManager()
  const sessions = join(dataDirectory, 'sessions')
  for (const id of ['active', 'held', 'idle'])
    createViewStore(dataDirectory, id)
  const active = DurableSessionStore.open(join(sessions, 'active'))
  try {
    await active.commit({
      savedSeq: 1,
      activeTurnId: 'running',
      resume: { vendorSessionId: 'running-vendor' },
      display: [],
      raw: [],
      ends: []
    })
  } finally {
    active.close()
  }
  const held = DurableSessionStore.open(join(sessions, 'held'))
  try {
    held.appendHistory('hold', [
      makeEntry('held', { type: 'message.held' }) as JsonValue
    ])
    held.queueCommand(
      {
        id: 'pending',
        command: { type: 'prompt', text: 'later' },
        owningTurnId: undefined,
        queued: true
      },
      0
    )
  } finally {
    held.close()
  }

  const open = vi.spyOn(DurableSessionStore, 'open')
  const state = vi.spyOn(DurableSessionStore.prototype, 'state')
  const revision = vi.spyOn(DurableSessionStore.prototype, 'historyRevision')
  const snapshot = vi.spyOn(DurableSessionStore.prototype, 'snapshotState')
  try {
    const idleView = {
      provider: 'fake',
      model: 'unknown',
      modelName: {
        id: 'unknown',
        maker: 'Unknown',
        family: null,
        version: null
      },
      settings: {},
      folder: dataDirectory,
      appendSystemPrompt: null,
      mcpServers: [],
      hostTools: [],
      vendorTools: { helpers: 'leave', questions: 'leave' },
      activeTurnId: null,
      pendingQuestionId: null,
      openApprovalIds: [],
      openNonBlockingApprovalIds: [],
      queueHold: null,
      state: 'idle',
      since: 0,
      vendorSessionId: null,
      pastVendorSessionIds: [],
      process: null,
      providerState: null,
      failure: null
    }
    const listed = await manager.listSessions()
    expect(listed).toEqual([
      {
        ...idleView,
        sessionId: 'active',
        state: 'working',
        activeTurnId: 'running',
        vendorSessionId: 'running-vendor'
      },
      { ...idleView, sessionId: 'held', queueHold: 'stopped' },
      { ...idleView, sessionId: 'idle' }
    ])
    expect(open).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()
    expect(state).not.toHaveBeenCalled()
    expect(revision).not.toHaveBeenCalled()
    const running = DurableSessionStore.open(join(sessions, 'active'))
    try {
      running.markStopped()
    } finally {
      running.close()
    }
    const stopped = await manager.getSession({
      sessionId: 'active' as SessionId
    })
    const saved = await manager.listSessions()
    expect(saved[0]).toMatchObject({
      activeTurnId: stopped.activeTurnId,
      state: stopped.state,
      vendorSessionId: stopped.vendorSessionId
    })
    expect(stopped.activeTurnId).toBeNull()
    await manager.deleteSession({ sessionId: 'idle' as SessionId })
    expect((await manager.listSessions()).map(view => view.sessionId)).toEqual([
      'active',
      'held'
    ])
  } finally {
    snapshot.mockRestore()
    revision.mockRestore()
    state.mockRestore()
    open.mockRestore()
    await manager.close()
  }
  const reopened = await openManager()
  try {
    expect(await reopened.listSessions()).toMatchObject([
      {
        sessionId: 'active',
        activeTurnId: null,
        vendorSessionId: 'running-vendor'
      },
      { sessionId: 'held', queueHold: 'stopped' }
    ])
  } finally {
    await reopened.close()
  }
})

test('tail and type index writes keep the past views warm across session lists', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-index-writes-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  const sessionId = 'session' as SessionId
  const files = createSessionFiles({
    sessionsRoot: join(dataDirectory, 'sessions')
  })
  const root = files.root(sessionId)
  const definition = {
    sessionId,
    providerId: 'fake',
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  }
  DurableSessionStore.create(root, definition).close()
  const promote = (from: Incarnation, to: Incarnation) => {
    const next = { ...definition, incarnation: to }
    DurableSessionStore.create(files.incarnation(sessionId, to), next).close()
    files.withIndex(sessionId, index =>
      files.promoteReplacement(
        index,
        {
          input: {
            sessionId,
            operationId: to,
            expected: { incarnation: from, historyRevision: 0 },
            mode: { kind: 'fresh' },
            historyChange: null
          },
          definition: next,
          result: { from, to, status: 'confirmed' },
          step: 'committed'
        },
        0,
        false
      )
    )
  }
  const archived = 'archived' as Incarnation
  promote(incarnation, archived)
  const archive = files.incarnation(sessionId, archived)
  const old = DurableSessionStore.open(archive)
  try {
    old.appendHistory('archived-notice', [
      {
        type: 'notice',
        sessionId,
        formatVersion: 1,
        id: 'notice',
        at: 1,
        message: 'saved'
      }
    ])
  } finally {
    old.close()
  }
  const archivePath = join(archive, 'session.sqlite')
  const db = new DatabaseSync(archivePath)
  try {
    // Simulate a migrated store whose type backfill has not run.
    db.exec(
      'DELETE FROM history_type; UPDATE history_type_mark SET position = 0'
    )
  } finally {
    db.close()
  }
  const active = 'active' as Incarnation
  promote(archived, active)
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: base,
    keeperBinary: 'unused',
    providers: []
  })
  const open = vi.spyOn(DurableSessionStore, 'open')
  const bindings = vi.spyOn(DurableSessionStore.prototype, 'savedBindings')
  const state = vi.spyOn(DurableSessionStore.prototype, 'state')
  const revision = vi.spyOn(DurableSessionStore.prototype, 'historyRevision')
  const snapshot = vi.spyOn(DurableSessionStore.prototype, 'snapshotState')
  try {
    await utimes(join(root, 'session.sqlite'), 1000, 1000)
    await utimes(archivePath, 1000, 1000)
    const first = await manager.listSessions()
    expect(first).toMatchObject([
      {
        sessionId,
        state: 'failed',
        activeTurnId: null,
        queueHold: null,
        pastVendorSessionIds: []
      }
    ])
    expect(state).not.toHaveBeenCalled()
    expect(revision).not.toHaveBeenCalled()
    // Attach leaves archived stores alone. The first list loads their view
    // metadata, and the warm list below must keep it after index writes.
    expect(open).toHaveBeenCalledWith(archive, expect.anything())
    files.withIndex(sessionId, index =>
      index.messageTailIndex().saveOpen('tail-index-update', {
        cursor: 0,
        messages: 0,
        entries: 0,
        lastByType: new Map(),
        held: false
      })
    )
    const backfill = DurableSessionStore.open(archive)
    try {
      expect(await backfill.ensureHistoryTypes(1)).toBe(true)
      expect(backfill.typedThrough()).toBe(1)
    } finally {
      backfill.close()
    }
    open.mockClear()
    bindings.mockClear()
    snapshot.mockClear()
    expect(await manager.listSessions()).toEqual(first)
    expect(snapshot).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    expect(bindings).not.toHaveBeenCalled()

    files.withIndex(sessionId, index =>
      index.setInitialResume({ vendorSessionId: 'root-resume' })
    )
    open.mockClear()
    expect(await manager.listSessions()).toMatchObject([
      { pastVendorSessionIds: ['root-resume'] }
    ])
    expect(open).not.toHaveBeenCalled()

    const next = 'next' as Incarnation
    promote(active, next)
    const promoted = DurableSessionStore.open(
      files.incarnation(sessionId, next)
    )
    try {
      promoted.setInitialResume({ vendorSessionId: 'next-resume' })
    } finally {
      promoted.close()
    }
    const fresh = await manager.getSession({ sessionId })
    open.mockClear()
    expect(fresh.vendorSessionId).toBe('next-resume')
    expect(await manager.listSessions()).toEqual([
      expect.objectContaining({
        vendorSessionId: fresh.vendorSessionId,
        pastVendorSessionIds: fresh.pastVendorSessionIds,
        state: fresh.state,
        failure: fresh.failure
      })
    ])
    expect(open).not.toHaveBeenCalled()
  } finally {
    snapshot.mockRestore()
    revision.mockRestore()
    state.mockRestore()
    bindings.mockRestore()
    open.mockRestore()
    await manager.close()
  }
})

test.each([
  'read',
  'update'
])('a transient list refresh failure recovers after a %s', async retryBy => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-unreadable-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  const sessionId = 'unreadable' as SessionId
  const files = createSessionFiles({
    sessionsRoot: join(dataDirectory, 'sessions')
  })
  createViewStore(dataDirectory, sessionId)
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: base,
    keeperBinary: 'unused',
    providers: []
  })
  try {
    expect(await manager.listSessions()).toMatchObject([{ sessionId }])
    const to = 'replacement' as Incarnation
    files.withIndex(sessionId, index => {
      const definition = { ...index.definition, incarnation: to }
      DurableSessionStore.create(
        files.incarnation(sessionId, to),
        definition
      ).close()
      const cause = new Error('unreadable replacement')
      const openStore = DurableSessionStore.open
      let openedCandidate = false
      const open = vi
        .spyOn(DurableSessionStore, 'open')
        .mockImplementation(directory => {
          if (directory === files.incarnation(sessionId, to)) {
            if (openedCandidate) throw cause
            openedCandidate = true
          }
          return openStore(directory)
        })
      try {
        files.promoteReplacement(
          index,
          {
            input: {
              sessionId,
              operationId: 'replace-unreadable',
              expected: { incarnation, historyRevision: 0 },
              mode: { kind: 'fresh' },
              historyChange: null
            },
            definition,
            result: { from: incarnation, to, status: 'confirmed' },
            step: 'committed'
          },
          0,
          false
        )
      } finally {
        open.mockRestore()
      }
    })
    if (retryBy === 'update') {
      const replacement = DurableSessionStore.open(
        files.incarnation(sessionId, to)
      )
      try {
        replacement.setInitialResume({ vendorSessionId: 'recovered' })
      } finally {
        replacement.close()
      }
      // Let the update-triggered retry run before calling list again.
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await manager.listSessions()).toMatchObject([
        { sessionId, vendorSessionId: 'recovered' }
      ])
      return
    }
    const open = vi.spyOn(DurableSessionStore, 'open')
    try {
      await expect(manager.listSessions()).rejects.toMatchObject({
        kind: 'other',
        message: 'The session log could not be read.',
        cause: expect.objectContaining({ message: 'unreadable replacement' })
      })
      expect(open).not.toHaveBeenCalled()
      await vi.waitFor(async () =>
        expect(await manager.listSessions()).toMatchObject([{ sessionId }])
      )
    } finally {
      open.mockRestore()
    }
  } finally {
    await manager.close()
  }
})

test('one failed initial list enumeration can recover without enumeration in the request', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-enumeration-retry-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  createViewStore(dataDirectory, 'recover-list')
  const cause = new Error('transient enumeration failure')
  let attempted = 0
  enumeration.onRead = () => {
    if (!new Error().stack?.includes('at ids (')) return
    if (++attempted === 1) throw cause
  }
  try {
    const manager = await createTestSessionManager({
      dataDirectory,
      socketRoot: base,
      keeperBinary: 'unused',
      providers: []
    })
    try {
      expect(attempted).toBe(2)
      await expect(manager.listSessions()).rejects.toBe(cause)
      expect(attempted).toBe(2)
      await vi.waitFor(async () =>
        expect(await manager.listSessions()).toMatchObject([
          { sessionId: 'recover-list' }
        ])
      )
      expect(attempted).toBe(3)
    } finally {
      await manager.close()
    }
  } finally {
    enumeration.onRead = undefined
  }
})

test.each([
  'indexed',
  'legacy'
])('a held %s prompt shields a later corrupt deferred row', async format => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-deferred-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  const sessionId = 'deferred' as SessionId
  const directory = join(dataDirectory, 'sessions', sessionId)
  createViewStore(dataDirectory, sessionId)
  const store = DurableSessionStore.open(directory)
  try {
    store.appendHistory('hold', [
      makeEntry(sessionId, { type: 'message.held' }) as JsonValue
    ])
    store.queueCommand(
      {
        id: 'eligible',
        command: { type: 'prompt', text: 'held' },
        owningTurnId: undefined,
        queued: true
      },
      0
    )
  } finally {
    store.close()
  }
  const database = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    if (format === 'legacy') database.exec('DROP TABLE deferred_view_facts')
    database.exec(
      "INSERT INTO deferred_commands(id, value) VALUES ('corrupt', x'00')"
    )
  } finally {
    database.close()
  }
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: base,
    keeperBinary: 'unused',
    providers: []
  })
  try {
    const view = await manager.getSession({ sessionId })
    expect(view.queueHold).toBe('stopped')
    const open = vi.spyOn(DurableSessionStore, 'open')
    try {
      expect(await manager.listSessions()).toMatchObject([
        { sessionId, queueHold: view.queueHold }
      ])
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }

    const scan = vi.spyOn(DurableSessionStore.prototype, 'deferredViewFacts')
    const lookup = vi.spyOn(
      DurableSessionStore.prototype,
      'hasHeldDeferredCommands'
    )
    try {
      const active = DurableSessionStore.open(directory)
      try {
        await active.commit({
          savedSeq: 1,
          activeTurnId: 'deferred-turn',
          resume: undefined,
          display: [],
          raw: [],
          ends: [],
          starts: [{ turnId: 'deferred-turn', commandId: 'eligible' }]
        })
      } finally {
        active.close()
      }
      expect(scan).not.toHaveBeenCalled()
      expect(lookup).not.toHaveBeenCalled()

      // Before the refresh, the same short-circuiting lookup as getSession
      // sees the newly exposed corruption without serving the old hold.
      await expect(manager.listSessions()).rejects.toMatchObject({
        kind: 'other',
        sessionId
      })
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(scan).not.toHaveBeenCalled()

      await new Promise<void>(resolve => setImmediate(resolve))
      expect(scan).toHaveBeenCalledTimes(1)
      await expect(manager.listSessions()).rejects.toMatchObject({
        kind: 'other',
        sessionId
      })
      expect(lookup).toHaveBeenCalledTimes(1)
      await expect(manager.getSession({ sessionId })).rejects.toMatchObject({
        kind: 'other',
        sessionId
      })
    } finally {
      scan.mockRestore()
      lookup.mockRestore()
    }
  } finally {
    await manager.close()
  }
})
