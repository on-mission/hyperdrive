import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { historyTypeCandidate } from '../../events/typed-read.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import type { Incarnation, Seq, SourceKey } from '../../keeper/record.js'
import { incarnation } from '../../test/fake-keeper.js'
import { fakeProvider } from '../../test/fake-provider.js'
import {
  type CreateSessionInput,
  DurableSessionStore
} from '../session-store.js'

const definition = {
  sessionId: 'session' as SessionId,
  providerId: fakeProvider().id,
  bodyVersion: 1,
  settings: {},
  incarnation,
  declaredTools: { tools: [], hash: 'empty' }
}

const commit = async (
  store: DurableSessionStore<null>,
  seq: number,
  padding = ''
) => {
  await store.commit({
    savedSeq: seq as Seq,
    activeTurnId: null,
    resume: undefined,
    display: [
      {
        type: 'event',
        key: `display-${seq}` as SourceKey,
        event: { type: 'text.completed', at: seq, text: 'kept' }
      },
      {
        type: 'event',
        key: `notice-${seq}` as SourceKey,
        event: { type: 'notice', at: seq, message: 'note' }
      }
    ],
    raw: [
      {
        type: 'raw',
        key: `raw-${seq}` as SourceKey,
        frame: { vendor: true, padding },
        at: seq
      },
      {
        type: 'raw',
        key: `raw-approval-${seq}` as SourceKey,
        frame: { type: 'approval.requested', approvalId: 'approval' },
        at: seq
      }
    ],
    starts: [{ turnId: 'turn', commandId: `command-${seq}` }],
    ends: []
  })
}

const changes = (label: string): JsonValue[] => [
  { type: 'notice', id: `${label}-notice`, at: 1, message: label },
  { kind: 'quit-turn', turnId: label }
]

const readTypeIndex = (directory: string) => {
  const db = new DatabaseSync(join(directory, 'session.sqlite'), {
    readOnly: true
  })
  try {
    return db
      .prepare(
        'SELECT type, position, offset FROM history_type ORDER BY type, position, offset'
      )
      .all()
  } finally {
    db.close()
  }
}

test('a commit writes the type index, and a partial fill extended matches a full build', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-history-type-'))
  const build = async (partial: boolean) => {
    const directory = join(root, partial ? 'partial' : 'full')
    const store = DurableSessionStore.create<null>(directory, definition)
    try {
      await commit(store, 1)
      store.appendHistory('first', changes('first'))
      if (partial) {
        store.close()
        const db = new DatabaseSync(join(directory, 'session.sqlite'))
        try {
          db.exec('DELETE FROM history_type WHERE position > 1')
          db.exec('UPDATE history_type_mark SET position = 1')
        } finally {
          db.close()
        }
        const reopened = DurableSessionStore.open<null>(directory)
        try {
          reopened.appendHistory('second', changes('second'))
          await reopened.ensureHistoryTypes()
          return {
            rows: readTypeIndex(directory),
            through: reopened.typedThrough(),
            revision: reopened.historyRevision()
          }
        } finally {
          reopened.close()
        }
      }
      store.appendHistory('second', changes('second'))
      await store.ensureHistoryTypes()
      return {
        rows: readTypeIndex(directory),
        through: store.typedThrough(),
        revision: store.historyRevision()
      }
    } finally {
      if (store) {
        try {
          store.close()
        } catch {
          // The partial case already closed it.
        }
      }
    }
  }
  try {
    const full = await build(false)
    const partial = await build(true)
    expect(partial.revision).toBe(full.revision)
    expect(partial.through).toBe(full.revision)
    expect(full.through).toBe(full.revision)
    expect(partial.rows).toEqual(full.rows)
    expect(full.rows).toContainEqual({
      type: 'text.completed',
      position: 1,
      offset: 0
    })
    expect(full.rows).toContainEqual({ type: 'notice', position: 1, offset: 1 })
    expect(full.rows).toContainEqual({
      type: 'raw-approval',
      position: 1,
      offset: 1
    })
    expect(full.rows.some(row => row['type'] === 'raw')).toBe(false)
    expect(full.rows).toContainEqual({
      type: 'prompt-start',
      position: 1,
      offset: 0
    })
    expect(full.rows).toContainEqual({
      type: 'quit-turn',
      position: 3,
      offset: -1
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('backfill commits a partial marker before yielding to the event loop', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-history-type-chunks-'))
  let store: DurableSessionStore<null> | undefined =
    DurableSessionStore.create<null>(directory, definition)
  let observer: DurableSessionStore<null> | undefined =
    DurableSessionStore.open<null>(directory)
  try {
    store!.appendHistory(
      'old-history',
      Array.from({ length: 2001 }, (_, row) => ({
        kind: 'quit-turn',
        turnId: `turn-${row}`
      }))
    )
    observer!.close()
    observer = undefined
    store!.close()
    store = undefined
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec(
        'DELETE FROM history_type; UPDATE history_type_mark SET position = 0'
      )
    } finally {
      db.close()
    }
    store = DurableSessionStore.open<null>(directory)
    observer = DurableSessionStore.open<null>(directory)

    const during = setImmediate().then(() => observer!.typedThrough())
    const through = store!.historyRevision()
    const [partial] = await Promise.all([
      during,
      store!.ensureHistoryTypes(through)
    ])
    expect(partial).toBeGreaterThan(0)
    expect(partial).toBeLessThan(through)
    expect(observer!.typedThrough()).toBe(through)
    expect(
      observer!.historyTypePositions(['quit-turn'], 0, through)
    ).toHaveLength(through)
  } finally {
    observer?.close()
    store?.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('large raw rows yield before the typed backfill reaches its row limit', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-history-type-bytes-'))
  let store: DurableSessionStore<null> | undefined =
    DurableSessionStore.create<null>(directory, definition)
  let observer: DurableSessionStore<null> | undefined =
    DurableSessionStore.open<null>(directory)
  try {
    const padding = 'x'.repeat(700 * 1024)
    for (let seq = 1; seq <= 3; seq++) await commit(store!, seq, padding)
    observer!.close()
    observer = undefined
    store!.close()
    store = undefined
    const baseline = readTypeIndex(directory)
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec(
        'DELETE FROM history_type; UPDATE history_type_mark SET position = 0'
      )
    } finally {
      db.close()
    }
    store = DurableSessionStore.open<null>(directory)
    observer = DurableSessionStore.open<null>(directory)
    const [partial, complete] = await Promise.all([
      setImmediate().then(() => observer!.typedThrough()),
      store!.ensureHistoryTypes()
    ])
    expect(partial).toBe(2)
    expect(complete).toBe(true)
    expect(observer!.typedThrough()).toBe(3)
    expect(readTypeIndex(directory)).toEqual(baseline)
  } finally {
    observer?.close()
    store?.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a fork seed is indexed with the row it was copied from', () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-history-type-seed-'))
  const sourceDir = join(root, 'source')
  const childDir = join(root, 'child')
  const source = DurableSessionStore.create<null>(sourceDir, definition)
  const childIncarnation = 'child' as Incarnation
  try {
    source.appendHistory('seeded', [
      { type: 'notice', id: 'seed-notice', at: 1, message: 'seed' }
    ])
    const seed = source.history(true)
    const child = DurableSessionStore.create<null>(childDir, {
      ...definition,
      incarnation: childIncarnation
    })
    try {
      child.stageCreation({} as CreateSessionInput, seed)
      const rows = readTypeIndex(childDir)
      // The saved notice has no envelope, so the projection emits a diagnostic
      // raw rather than a notice. The copy is indexed as that raw.
      expect(rows).toContainEqual({
        type: historyTypeCandidate,
        position: 1,
        offset: -1
      })
      expect(child.typedThrough()).toBe(child.historyRevision())
    } finally {
      child.close()
    }
  } finally {
    source.close()
    rmSync(root, { recursive: true, force: true })
  }
})
