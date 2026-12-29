import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test, vi } from 'vitest'
import { makeEntry } from '../../events/projection.js'
import type { JsonValue } from '../../events/values.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createSessionFiles } from '../files/session-files.js'
import { createSessionHistory } from '../files/session-history.js'
import { DurableSessionStore } from '../session-store.js'
import { historyGeneration } from '../store-migrations/14-history-generation.js'
import { deferHistoryRepair } from '../store-migrations/deferred-repair.js'

test('a history generation changes on rewrites and stays stable on appends', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE history (position INTEGER PRIMARY KEY, value TEXT);
      CREATE TABLE history_raw (position INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO history VALUES (1, 'one'), (3, 'three');
    `)
    historyGeneration.run(db, { otherStores: [] })
    const generation = () =>
      db.prepare('SELECT * FROM history_generation').get()
    const initial = generation()
    expect(initial).toMatchObject({ id: expect.any(String), rewrite: null })

    db.exec(`
      INSERT INTO history_raw VALUES (4, 'raw-four');
      INSERT INTO history VALUES (4, 'four'), (5, 'five');
    `)
    expect(generation()).toEqual(initial)
    for (const write of [
      "INSERT INTO history VALUES (2, 'two')",
      "INSERT OR REPLACE INTO history VALUES (5, 'replaced head')",
      "INSERT INTO history_raw VALUES (5, 'late raw')",
      "INSERT INTO history_raw VALUES (1, 'old raw')",
      "UPDATE history SET value = 'changed' WHERE position = 2",
      "UPDATE history_raw SET value = 'changed' WHERE position = 1",
      'DELETE FROM history WHERE position = 2',
      'DELETE FROM history_raw WHERE position = 1'
    ]) {
      const prior = generation()
      db.exec(write)
      expect(generation()).toMatchObject({
        id: initial?.['id'],
        rewrite: expect.any(String)
      })
      expect(generation()).not.toEqual(prior)
    }
  } finally {
    db.close()
  }
})

test('an archived Hyper repair invalidates the warm epoch before it returns to the host', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-history-generation-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const files = createSessionFiles({ sessionsRoot: root })
  const open = files.open
  let archiveOpens = 0
  const history = createSessionHistory({
    ...files,
    open(id, incarnation) {
      if (incarnation === 'archived') archiveOpens++
      return open(id, incarnation)
    }
  })
  onTestFinished(() => history.clearEpochs())
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  DurableSessionStore.create(files.root(sessionId), definition).close()
  const initial = history.epoch(sessionId)
  const promote = (from: Incarnation, to: Incarnation) => {
    const current = history.snapshot(sessionId)
    const definition = { ...current.definition, incarnation: to }
    const candidate = DurableSessionStore.create(
      files.incarnation(sessionId, to),
      { ...definition, providerId: 'codex' }
    )
    try {
      if (to === 'archived') {
        candidate.appendHistory('old-page', [
          makeEntry(sessionId, {
            type: 'tool.started',
            turnId: 'turn',
            toolCallId: 'tool',
            name: 'probe/show_card',
            kind: 'mcp',
            input: '{}'
          }) as JsonValue,
          makeEntry(sessionId, {
            type: 'tool.completed',
            turnId: 'turn',
            toolCallId: 'tool',
            output: 'Card',
            status: 'completed',
            resources: [{ uri: 'ui://card' }]
          }) as JsonValue
        ])
        const db = new DatabaseSync(join(candidate.directory, 'session.sqlite'))
        try {
          deferHistoryRepair(db, 'codex-tool-page', 2)
        } finally {
          db.close()
        }
      }
    } finally {
      candidate.close()
    }
    files.withIndex(sessionId, index =>
      files.promoteReplacement(
        index,
        {
          input: {
            sessionId,
            operationId: to,
            expected: {
              incarnation: from,
              historyRevision: current.historyRevision
            },
            mode: { kind: 'fresh' },
            historyChange: { kind: 'replacement' }
          },
          definition,
          result: { from, to, status: 'confirmed' },
          step: 'committed'
        },
        current.historyRevision + 1,
        false
      )
    )
    expect(history.epoch(sessionId)).toBe(initial)
  }
  const archived = 'archived' as Incarnation
  promote(incarnation, archived)
  promote(archived, 'active' as Incarnation)
  expect(history.snapshot(sessionId).epoch).toBe(initial)
  const warmedOpens = archiveOpens
  expect(history.epoch(sessionId)).toBe(initial)
  expect(history.epoch(sessionId)).toBe(initial)
  expect(archiveOpens).toBe(warmedOpens)

  const folder = files.incarnation(sessionId, archived)
  let observed: string | undefined
  const repair = DurableSessionStore.prototype.repairSavedHistory
  const spy = vi
    .spyOn(DurableSessionStore.prototype, 'repairSavedHistory')
    .mockImplementation(async function (
      this: DurableSessionStore<JsonValue>,
      ...args
    ) {
      const changed = await repair.apply(this, args)
      if (changed) observed = history.epoch(sessionId)
      return changed
    })
  onTestFinished(() => spy.mockRestore())
  await files.prepareHistory(sessionId)
  const rewritten = history.snapshot(sessionId).epoch
  expect(rewritten).not.toBe(initial)
  expect(observed).toBe(rewritten)
  expect(history.epoch(sessionId)).toBe(rewritten)

  rmSync(folder, { recursive: true })
  const reopened = createSessionHistory(
    createSessionFiles({ sessionsRoot: root })
  )
  const missing = reopened.epoch(sessionId)
  expect(missing).not.toBe(rewritten)
  expect(missing).not.toBe(initial)
  expect(missing).toBe(reopened.snapshot(sessionId).epoch)
})

test('commit, local diagnostics and seeding append their raw companions without an epoch change', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-generation-raw-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  const store = DurableSessionStore.create<JsonValue>(directory, definition)
  try {
    const generation = store.historyGeneration()
    const raw = {
      type: 'raw' as const,
      key: 'frame' as SourceKey,
      frame: { payload: 'unified' },
      at: 1
    }
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      starts: [],
      ends: [],
      display: [],
      raw: [raw]
    })
    expect(store.historyGeneration()).toEqual(generation)
    const diagnostic = makeEntry(sessionId, {
      type: 'raw',
      issue: 'fixture',
      frame: { payload: 'diagnostic' }
    }) as unknown as JsonValue
    store.appendHistory('local-diagnostic', [diagnostic])
    expect(store.historyGeneration()).toEqual(generation)
    const original = store.history()
    store.stageCreation(
      {
        providerId: definition.providerId,
        settings: definition.settings,
        declaredTools: definition.declaredTools
      },
      original
    )
    expect(store.historyGeneration()).toEqual(generation)
    expect(store.history()).toHaveLength(original.length * 2)
  } finally {
    store.close()
  }
})

test('a legacy journal preserves the committed root suffix when its next archive is missing', async () => {
  const { encodeSavedValue, decodeSavedValue } = await import(
    '../saved-value.js'
  )
  const root = mkdtempSync(join(tmpdir(), 'hyper-gen-old-journal-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const files = createSessionFiles({ sessionsRoot: root })
  const source = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  const append = (store: DurableSessionStore<JsonValue>, id: string) =>
    store.appendHistory(id, [
      makeEntry(sessionId, { type: 'notice', message: id }, id, 1) as JsonValue
    ])
  const index = DurableSessionStore.create(files.root(sessionId), source)
  const archived = 'old-child' as Incarnation
  const active = 'active' as Incarnation
  const promote = (
    from: Incarnation,
    to: Incarnation,
    admittedAt: number,
    base: number
  ) => {
    const definition = { ...source, incarnation: to }
    const child = DurableSessionStore.create(
      files.incarnation(sessionId, to),
      definition
    )
    try {
      append(child, to)
    } finally {
      child.close()
    }
    files.promoteReplacement(
      index,
      {
        input: {
          sessionId,
          operationId: to,
          expected: { incarnation: from, historyRevision: admittedAt },
          mode: { kind: 'fresh' },
          historyChange: { kind: 'replacement' }
        },
        definition,
        result: { from, to, status: 'confirmed' },
        step: 'committed'
      },
      base,
      false
    )
  }
  try {
    append(index, 'root-prompt')
    append(index, 'root-flush-after-admission')
    promote(incarnation, archived, 1, 3)
    promote(archived, active, 4, 5)
  } finally {
    index.close()
  }
  const db = new DatabaseSync(join(files.root(sessionId), 'session.sqlite'))
  try {
    const row = db
      .prepare('SELECT value FROM replacements WHERE id = ?')
      .get(archived)
    if (row === undefined) throw Error('Missing archived replacement')
    const {
      historyBase: _base,
      sequenceBaseline: _seq,
      ...legacy
    } = decodeSavedValue(row['value'] as Uint8Array) as {
      historyBase: number
      sequenceBaseline: unknown
    }
    db.prepare('UPDATE replacements SET value = ? WHERE id = ?').run(
      encodeSavedValue(legacy),
      archived
    )
  } finally {
    db.close()
  }
  const intact = createSessionHistory(files).snapshot(sessionId)
  expect(intact.segments.map(({ base, last }) => [base, last])).toEqual([
    [0, 2],
    [3, 1],
    [5, 1]
  ])
  rmSync(files.incarnation(sessionId, archived), { recursive: true })
  const reopened = createSessionHistory(
    createSessionFiles({ sessionsRoot: root })
  )
  const reduced = reopened.snapshot(sessionId)
  expect(reduced.epoch).not.toBe(intact.epoch)
  expect(reopened.sequenceHead(sessionId).tail).toEqual(reduced.tail)
  expect(reduced.segments.map(({ base, last }) => [base, last])).toEqual([
    [0, 2],
    [3, 1]
  ])
})
