import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { historyBatchThrough } from '../../conversation/history.js'
import { createSharedProjection, makeEntry } from '../../events/projection.js'
import { createSequencedProjection } from '../../events/sequenced-projection.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'
import { createSessionFiles } from '../files/session-files.js'
import { createSessionHistory } from '../files/session-history.js'
import type { RetainedForkRange } from '../fork-retention.js'
import {
  type RetainedForkPart,
  readRetainedFork
} from '../retained-fork-reader.js'
import {
  DurableSessionStore,
  type HistoryEntry,
  type ReplacementPlan
} from '../session-store.js'

test('a retained prefix matches copied raw and sequenced reads after a promotion rewrite', () => {
  const folder = mkdtempSync(join(testTempRoot(), 'retained-oracle-'))
  const files = createSessionFiles({ sessionsRoot: folder })
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  const parentDirectory = files.root(sessionId)
  const parent = DurableSessionStore.create<JsonValue>(
    parentDirectory,
    definition
  )
  const next = 'candidate' as Incarnation
  const candidateDirectory = files.incarnation(sessionId, next)
  const candidateDefinition = { ...definition, incarnation: next }
  const candidate = DurableSessionStore.create<JsonValue>(
    candidateDirectory,
    candidateDefinition
  )
  const childId = 'child' as SessionId
  const childDefinition = {
    ...definition,
    sessionId: childId,
    incarnation: 'child-binding' as Incarnation
  }
  const copied = DurableSessionStore.create<JsonValue>(
    files.root(childId),
    childDefinition
  )
  const target = { ...definition, operationId: 'create', sessionId }
  const row = (offset: number, type: string) =>
    JSON.stringify([next, 'note', 'note', 5, offset, type]) as SourceKey
  const batch: HistoryEntry<JsonValue> = {
    cursor: { entry: 1, eventIndex: null },
    incarnation: next,
    definition: candidateDefinition,
    resume: undefined,
    type: 'batch',
    batch: {
      savedSeq: 5,
      activeTurnId: null,
      ends: [],
      resume: undefined,
      raw: [10, 30].map(offset => ({
        type: 'raw',
        at: offset,
        key: row(offset, 'raw'),
        frame: { offset }
      })),
      display: [10, 30].map(offset => ({
        type: 'event',
        key: row(offset, 'notice'),
        event: { type: 'notice', at: offset, message: String(offset) }
      }))
    }
  }
  const change = makeEntry(
    sessionId,
    { type: 'notice', message: 'promotion' },
    'promotion',
    2
  ) as JsonValue
  const plan: ReplacementPlan = {
    input: {
      sessionId,
      operationId: 'promotion',
      expected: { incarnation, historyRevision: 1 },
      mode: { kind: 'fresh' },
      historyChange: { kind: 'replacement', event: change }
    },
    definition: candidateDefinition,
    result: { from: incarnation, to: next, status: 'confirmed' },
    step: 'committed'
  }
  try {
    parent.appendHistory('parent', [
      makeEntry(
        sessionId,
        { type: 'notice', message: 'parent' },
        'parent',
        1
      ) as JsonValue
    ])
    candidate.stageCreation(target, [batch])
    files.promoteReplacement(parent, plan, 2, false)
    const history = createSessionHistory(files)
    const original = history.read({ sessionId, raw: true })
    expect(original.entries.map(entry => entry.cursor.entry)).toEqual([1, 2, 3])
    const promotion = original.entries[1]!
    expect(promotion).toMatchObject({
      type: 'change',
      change: plan.input.historyChange
    })
    const last = original.entries[2]!
    if (last.type !== 'batch') throw new Error('The fixture lost its batch.')
    const marker: HistoryEntry<JsonValue> = {
      type: 'change',
      cursor: { entry: 4, eventIndex: null },
      incarnation: childDefinition.incarnation,
      definition: childDefinition,
      resume: undefined,
      change: makeEntry(
        childId,
        { type: 'notice', message: 'child marker' },
        'child-marker',
        4
      ) as JsonValue
    }
    copied.stageCreation({ ...target, sessionId: childId }, [
      original.entries[0]!,
      promotion,
      { ...last, batch: historyBatchThrough(last.batch, 0) },
      marker
    ])

    const pin = (
      store: DurableSessionStore<JsonValue>,
      id: string,
      base: number,
      cut = false
    ) => {
      store.fenceRetainedHistory()
      const { id: storeId, rewrite } = store.historyGeneration()
      const range: RetainedForkRange = {
        storeId,
        generation: rewrite,
        first: 1,
        last: 1,
        base,
        ...(cut ? { through: { entry: 1, eventIndex: 0 } } : {})
      }
      store.pinRetainedRange(id, range)
      return {
        kind: 'range',
        pin: id,
        range,
        bindings: store.savedBindings()
      } as const
    }
    const prefix = [
      pin(parent, 'root', 0),
      { kind: 'marker', row: promotion },
      pin(candidate, 'candidate', 2, true)
    ] as const satisfies readonly RetainedForkPart<JsonValue>[]
    const referencedDefinition = {
      ...childDefinition,
      sessionId: 'referenced' as SessionId
    }
    const referenced = DurableSessionStore.create<JsonValue>(
      files.root(referencedDefinition.sessionId),
      referencedDefinition
    )
    const reservation = {
      child: referencedDefinition.sessionId,
      operation: 'reference',
      ranges: [prefix[0].range, prefix[2].range],
      manifest: [...prefix, { kind: 'marker' as const, row: marker }]
    }
    try {
      referenced.fenceRetainedHistory()
      referenced.stageCreation(
        {
          ...target,
          sessionId: reservation.child,
          operationId: reservation.operation
        },
        [],
        undefined,
        undefined,
        reservation
      )
      expect(referenced.retainedForkReceipt()).toEqual(reservation)
      expect(referenced.history()).toEqual([])
    } finally {
      referenced.close()
    }
    const read = (parts: readonly RetainedForkPart<JsonValue>[]) =>
      [
        ...readRetainedFork(
          parts,
          id => ({
            store: id === prefix[0].range.storeId ? parent : candidate,
            close: () => undefined
          }),
          true,
          1
        )
      ].flat()
    const project = (entries: readonly HistoryEntry<JsonValue>[]) => [
      ...createSequencedProjection(() =>
        createSharedProjection(childId)
      ).iterate({
        definition: childDefinition,
        historyRevision: entries.length,
        entries: [...entries],
        resume: undefined
      })
    ]
    const reopened = DurableSessionStore.open(files.root(reservation.child), {
      retainedHistory: true
    })
    const manifest = reopened.retainedForkReceipt()?.manifest
    reopened.close()
    if (manifest === undefined)
      throw new Error('The retained receipt lost its manifest.')
    const oracle = copied.history()
    const compare = () => {
      const referenced = read(manifest)
      expect(referenced).toEqual(oracle)
      expect(project(referenced)).toEqual(project(oracle))
      expect(referenced[2]).toMatchObject({
        batch: {
          raw: [{ frame: { offset: 10 } }],
          display: [{ event: { message: '10' } }]
        }
      })
    }
    compare()
    parent.saveReplacement({
      ...plan,
      input: { ...plan.input, historyChange: { kind: 'replacement' } }
    })
    expect(
      parent.retainedMetadataPreimage(
        'root',
        'replacements',
        plan.input.operationId
      )
    ).toBeDefined()
    const db = new DatabaseSync(join(candidateDirectory, 'session.sqlite'))
    try {
      db.exec('DELETE FROM history_raw; DELETE FROM history;')
    } finally {
      db.close()
    }
    // A descendant made after the rewrite borrows the original physical pins.
    const descendantPrefix = structuredClone(prefix)
    expect(read(descendantPrefix)).toEqual(oracle.slice(0, 3))
    compare()
  } finally {
    copied.close()
    candidate.close()
    parent.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
