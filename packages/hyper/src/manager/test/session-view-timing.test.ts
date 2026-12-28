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

test('listing reports one phase breakdown at 100 ms and stays quiet at 99 ms', async () => {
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
    const fast = await manager.listSessions()
    expect(fast).toMatchObject([{ sessionId }])
    expect(reports).toEqual([])

    summaryMs = 90
    expect(await manager.listSessions()).toEqual(fast)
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

test('a list taking 300 ms splits enumeration from views and reports the slowest three', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-timing-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  const durations = new Map([
    ['a', 5],
    ['b', 86],
    ['c', 73],
    ['d', 95]
  ])
  for (const id of durations.keys()) createViewStore(dataDirectory, id)
  const reports: Diagnostic[] = []
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: base,
    keeperBinary: 'unused',
    providers: [],
    report: diagnostic => reports.push(diagnostic)
  })

  let clock = 0
  enumeration.onRead = () => {
    clock += 40
  }
  const historySummary = DurableSessionStore.prototype.historySummary
  const perf = vi.spyOn(performance, 'now').mockImplementation(() => clock)
  const summary = vi
    .spyOn(DurableSessionStore.prototype, 'historySummary')
    .mockImplementation(function (this: DurableSessionStore<JsonValue>) {
      clock += durations.get(this.definition.sessionId) ?? 0
      return historySummary.call(this)
    })
  try {
    reports.length = 0
    const sessions = await manager.listSessions()
    expect(sessions.map(session => session.sessionId)).toEqual([
      'a',
      'b',
      'c',
      'd'
    ])
    expect(reports).toEqual([])

    durations.set('a', 6)
    expect(await manager.listSessions()).toEqual(sessions)
    expect(reports).toEqual([
      {
        message:
          'Slow session list: total=300.0ms sumOfViews=260.0ms enumerate=40.0ms other=0.0ms sessions=4 slowest=' +
          [
            ['d', '95'],
            ['b', '86'],
            ['c', '73']
          ]
            .map(
              ([id, ms]) =>
                `${id}=${ms}.0ms (openActive=0.0ms state=0.0ms snapshotState=0.0ms historySummary=${ms}.0ms pastIncarnations=0.0ms pastStoresOpened=0 savedBindings=0.0ms heldDeferred=0.0ms close=0.0ms sessionViewSchema.parse=0.0ms)`
            )
            .join(' ')
      }
    ])
  } finally {
    enumeration.onRead = undefined
    summary.mockRestore()
    perf.mockRestore()
    await manager.close()
  }
})

test('idle, active and held session views skip full state and history positions', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-view-only-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: base,
    keeperBinary: 'unused',
    providers: []
  })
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
    expect(await manager.listSessions()).toEqual([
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
    expect(open.mock.calls.map(([path]) => path)).toEqual(
      ['active', 'held', 'idle'].map(id => join(sessions, id))
    )
    expect(snapshot).toHaveBeenCalledTimes(3)
    expect(state).not.toHaveBeenCalled()
    expect(revision).not.toHaveBeenCalled()
  } finally {
    snapshot.mockRestore()
    revision.mockRestore()
    state.mockRestore()
    open.mockRestore()
    await manager.close()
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
    expect(open.mock.calls.some(([directory]) => directory === archive)).toBe(
      true
    )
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
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(open.mock.calls.some(([directory]) => directory === archive)).toBe(
      false
    )
    expect(bindings).not.toHaveBeenCalled()

    files.withIndex(sessionId, index =>
      index.setInitialResume({ vendorSessionId: 'root-resume' })
    )
    open.mockClear()
    expect(await manager.listSessions()).toMatchObject([
      { pastVendorSessionIds: ['root-resume'] }
    ])
    expect(open.mock.calls.some(([directory]) => directory === archive)).toBe(
      false
    )
  } finally {
    snapshot.mockRestore()
    revision.mockRestore()
    state.mockRestore()
    bindings.mockRestore()
    open.mockRestore()
    await manager.close()
  }
})
