import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { serialize } from 'node:v8'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import { createSessionFiles } from '../files/session-files.js'
import { createSessionHistory } from '../files/session-history.js'
import { savedSnapshot, savedViewSnapshot } from '../files/session-snapshot.js'
import { DurableSessionStore } from '../session-store.js'

test('the promoted view reuses the full archive walk and refreshes after store changes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-past-session-view-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const files = createSessionFiles({ sessionsRoot: directory })
  const history = createSessionHistory(files)
  const id = 'session' as SessionId
  const root = 'root' as Incarnation
  const archive = 'archive' as Incarnation
  const active = 'active' as Incarnation
  const definition = (incarnation: Incarnation) => ({
    sessionId: id,
    providerId: 'fake',
    bodyVersion: 1,
    incarnation,
    settings: { model: 'configured' },
    declaredTools: { tools: [], hash: 'empty' }
  })
  const promoted = (from: Incarnation, to: Incarnation) => {
    const { expected: previous } = savedSnapshot(files, id)
    DurableSessionStore.create(
      files.incarnation(id, to),
      definition(to)
    ).close()
    files.withIndex(id, index =>
      files.promoteReplacement(
        index,
        {
          input: {
            sessionId: id,
            operationId: to,
            expected: {
              incarnation: from,
              historyRevision: previous.historyRevision
            },
            mode: { kind: 'fresh' },
            historyChange: null
          },
          definition: definition(to),
          result: { from, to, status: 'confirmed' },
          step: 'committed'
        },
        previous.historyRevision + 1,
        false
      )
    )
  }
  const path = (incarnation: Incarnation) =>
    incarnation === root ? files.root(id) : files.incarnation(id, incarnation)
  const resume = (incarnation: Incarnation, vendorSessionId: string) => {
    const store = DurableSessionStore.open(path(incarnation))
    try {
      store.setInitialResume({ vendorSessionId })
    } finally {
      store.close()
    }
  }
  const writeSummary = (incarnation: Incarnation, summary: object) => {
    const db = new DatabaseSync(join(path(incarnation), 'session.sqlite'))
    try {
      db.prepare('UPDATE history_head SET value = ?').run(serialize(summary))
    } finally {
      db.close()
    }
  }
  const start = { at: 2, model: 'start-model', folder: '/root' }
  const forkedFrom = {
    sessionId: 'parent',
    bindingId: 'source',
    throughTurn: null,
    ephemeral: false
  }
  DurableSessionStore.create(files.root(id), definition(root)).close()
  resume(root, 'root-vendor')
  writeSummary(root, { start, projection: { since: 3 } })
  promoted(root, archive)
  resume(archive, 'repeated')
  writeSummary(archive, { forkedFrom, projection: { since: 5 } })
  promoted(archive, active)
  resume(active, 'live')
  writeSummary(active, { seedVendorIds: ['seed', 'repeated', 'live'] })

  const beforePromotion = history.epoch(id)
  const view = () => savedViewSnapshot(files, id, false, undefined)
  const full = savedSnapshot(files, id, true)
  const {
    expected,
    historyTail,
    hasUserMessages,
    pendingHandoff,
    ...viewFields
  } = full
  files.invalidatePastViews(id)
  const fullBindings = vi.spyOn(DurableSessionStore.prototype, 'savedBindings')
  const narrowBindings = vi.spyOn(
    DurableSessionStore.prototype,
    'savedViewBindings'
  )
  onTestFinished(() => {
    narrowBindings.mockRestore()
    fullBindings.mockRestore()
  })
  const first = view()
  expect(fullBindings).not.toHaveBeenCalled()
  expect(narrowBindings).toHaveBeenCalledTimes(3)
  expect(first).toEqual({ ...viewFields, queueHold: null })
  expect(first).toMatchObject({
    start,
    forkedFrom,
    since: 5,
    pastVendorSessionIds: ['seed', 'repeated', 'root-vendor']
  })
  const readPastView = vi.spyOn(files, 'readPastView')
  const plans = vi.spyOn(DurableSessionStore.prototype, 'replacements')
  onTestFinished(() => {
    plans.mockRestore()
    readPastView.mockRestore()
  })
  const promotion = vi.spyOn(DurableSessionStore.prototype, 'promotion')
  try {
    expect(view()).toEqual(first)
    expect(promotion).toHaveBeenCalledTimes(1)
  } finally {
    promotion.mockRestore()
  }
  expect(plans).not.toHaveBeenCalled()
  // The identity and WAL stats are both inside readPastView.
  expect(readPastView).not.toHaveBeenCalled()

  resume(active, 'next-vendor')
  expect(view().pastVendorSessionIds).toEqual([
    'seed',
    'repeated',
    'live',
    'root-vendor'
  ])
  expect(plans).not.toHaveBeenCalled()
  expect(readPastView).not.toHaveBeenCalled()

  const restarted = 'restarted' as Incarnation
  const store = DurableSessionStore.open(path(active))
  try {
    store.beginIncarnation(
      definition(restarted),
      {
        from: active,
        to: restarted,
        step: 'old-stopped',
        body: null,
        bodyVersion: 1,
        resume: { vendorSessionId: 'after-restart' }
      },
      1
    )
  } finally {
    store.close()
  }
  expect(view().pastVendorSessionIds).toEqual([
    'seed',
    'repeated',
    'live',
    'root-vendor',
    'next-vendor'
  ])
  expect(plans).toHaveBeenCalledTimes(1)

  const next = 'next' as Incarnation
  promoted(restarted, next)
  expect(view().pastVendorSessionIds).toEqual([
    'root-vendor',
    'repeated',
    'next-vendor',
    'after-restart'
  ])
  expect(plans).toHaveBeenCalledTimes(2)

  files.invalidatePastViews(id)
  view()
  expect(plans).toHaveBeenCalledTimes(3)

  const repair = Promise.withResolvers<boolean>()
  const pendingRepairs = vi
    .spyOn(DurableSessionStore.prototype, 'pendingHistoryRepairs')
    .mockImplementation(function (this: DurableSessionStore<null>) {
      return this.directory === path(archive) ? ['grok-finished-tools'] : []
    })
  const runRepair = vi
    .spyOn(DurableSessionStore.prototype, 'repairSavedHistory')
    .mockReturnValue(repair.promise)
  const finish = vi
    .spyOn(DurableSessionStore.prototype, 'finishHistoryRepair')
    .mockImplementation(() => {})
  files.invalidatePastViews(id)
  const preparing = files.prepareHistory(id)
  try {
    view()
    view()
    expect(plans).toHaveBeenCalledTimes(5)
  } finally {
    repair.resolve(false)
    await preparing
    finish.mockRestore()
    runRepair.mockRestore()
    pendingRepairs.mockRestore()
  }
  view()
  view()
  expect(plans).toHaveBeenCalledTimes(7)

  files.invalidatePastViews(id)
  const openArchive = vi.spyOn(files, 'open').mockImplementationOnce(() => {
    throw new Error('archive unavailable')
  })
  try {
    expect(view().pastVendorSessionIds).not.toContain('repeated')
    expect(view().pastVendorSessionIds).toContain('repeated')
  } finally {
    openArchive.mockRestore()
  }

  // An archive with a WAL already present when the aggregate is built stays fresh.
  files.invalidatePastViews(id)
  const writer = new DatabaseSync(join(path(archive), 'session.sqlite'))
  try {
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
    const save = writer.prepare('UPDATE state SET resume = ?')
    save.run(serialize({ vendorSessionId: 'wal-first' }))
    expect(view().pastVendorSessionIds).toContain('wal-first')
    save.run(serialize({ vendorSessionId: 'wal-second' }))
    expect(view().pastVendorSessionIds).toContain('wal-second')
  } finally {
    writer.close()
  }
  expect(history.epoch(id)).toBe(beforePromotion)
})

test('a narrow archive hit cannot hide a damaged binding from a full snapshot', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-past-binding-modes-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const reports: string[] = []
  const files = createSessionFiles({
    sessionsRoot: directory,
    report: message => reports.push(message)
  })
  const id = 'session' as SessionId
  const root = 'root' as Incarnation
  const archive = 'archive' as Incarnation
  const active = 'active' as Incarnation
  const definition = {
    sessionId: id,
    providerId: 'fake',
    bodyVersion: 1,
    incarnation: root,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  }
  DurableSessionStore.create(files.root(id), definition).close()
  const promote = (from: Incarnation, to: Incarnation) => {
    const next = { ...definition, incarnation: to }
    DurableSessionStore.create(files.incarnation(id, to), next).close()
    files.withIndex(id, index =>
      files.promoteReplacement(
        index,
        {
          input: {
            sessionId: id,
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
  promote(root, archive)
  const db = new DatabaseSync(
    join(files.incarnation(id, archive), 'session.sqlite')
  )
  try {
    db.prepare('INSERT INTO bindings VALUES (?, ?, ?)').run(
      'damaged',
      Buffer.from('invalid definition'),
      serialize({ vendorSessionId: 'archived-vendor' })
    )
  } finally {
    db.close()
  }
  promote(archive, active)

  const view = () => savedViewSnapshot(files, id, false, undefined)
  expect(view().pastVendorSessionIds).toEqual(['archived-vendor'])
  expect(reports).toEqual([])
  expect(savedSnapshot(files, id, true).pastVendorSessionIds).toEqual([])
  expect(reports).toEqual([
    expect.stringContaining('archive could not be read')
  ])
  expect(view().pastVendorSessionIds).toEqual(['archived-vendor'])
})
