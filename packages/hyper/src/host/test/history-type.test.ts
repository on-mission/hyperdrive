import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import { historyTypeCandidate } from '../../events/typed-read.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import type { Incarnation, Seq, SourceKey } from '../../keeper/record.js'
import { incarnation } from '../../test/fake-keeper.js'
import { fakeProvider } from '../../test/fake-provider.js'
import { decodeSavedValue, encodeSavedValue } from '../saved-value.js'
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
  padding = '',
  approval = true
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
      ...(approval
        ? [
            {
              type: 'raw' as const,
              key: `raw-approval-${seq}` as SourceKey,
              frame: { type: 'approval.requested', approvalId: 'approval' },
              at: seq
            }
          ]
        : [])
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
  const store = DurableSessionStore.create<null>(directory, definition)
  const observer = DurableSessionStore.open<null>(directory)
  try {
    store.appendHistory(
      'old-history',
      Array.from({ length: 2001 }, (_, row) => ({
        kind: 'quit-turn',
        turnId: `turn-${row}`
      }))
    )
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec(
        'DELETE FROM history_type; UPDATE history_type_mark SET position = 0'
      )
    } finally {
      db.close()
    }

    const during = setImmediate().then(() => observer.typedThrough())
    const through = store.historyRevision()
    const [partial] = await Promise.all([
      during,
      store.ensureHistoryTypes(through)
    ])
    expect(partial).toBeGreaterThan(0)
    expect(partial).toBeLessThan(through)
    expect(observer.typedThrough()).toBe(through)
    expect(
      observer.historyTypePositions(['quit-turn'], 0, through)
    ).toHaveLength(through)
  } finally {
    observer.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('large raw rows yield before the typed backfill reaches its row limit', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-history-type-bytes-'))
  const store = DurableSessionStore.create<null>(directory, definition)
  const observer = DurableSessionStore.open<null>(directory)
  try {
    const padding = 'x'.repeat(700 * 1024)
    for (let seq = 1; seq <= 3; seq++) await commit(store, seq, padding)
    const baseline = readTypeIndex(directory)
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec(
        'DELETE FROM history_type; UPDATE history_type_mark SET position = 0'
      )
    } finally {
      db.close()
    }
    const [partial, complete] = await Promise.all([
      setImmediate().then(() => observer.typedThrough()),
      store.ensureHistoryTypes()
    ])
    expect(partial).toBe(2)
    expect(complete).toBe(true)
    expect(observer.typedThrough()).toBe(3)
    expect(readTypeIndex(directory)).toEqual(baseline)
  } finally {
    observer.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('typed backfill opens vendor batches only for approval candidates or unknown hints', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-history-type-hints-'))
  const store = DurableSessionStore.create<null>(directory, definition)
  const decode = vi.spyOn(
    store as unknown as {
      decodeRawHistory(bytes: Uint8Array, codec: unknown): Uint8Array
    },
    'decodeRawHistory'
  )
  try {
    await commit(store, 1, '', false) // Inline validated empty list.
    await commit(store, 2) // Inline approval candidate.
    await commit(store, 3, '', false) // Legacy row gains side-table hints.
    await commit(store, 4) // Old side-table layout has only keys.
    await commit(store, 5) // Invalid inline offsets.
    await commit(store, 6, '', false) // A raw rewrite invalidates inline hints.
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      const read = db.prepare('SELECT value FROM history WHERE position = ?')
      const write = db.prepare(
        'UPDATE history SET value = ? WHERE position = ?'
      )
      const display = (position: number) =>
        decodeSavedValue(read.get(position)?.['value'] as Uint8Array) as {
          rawKeys: readonly string[]
          rawApprovalOffsets?: unknown
        }
      for (const position of [3, 4]) {
        const saved = display(position)
        delete saved.rawApprovalOffsets
        write.run(encodeSavedValue(saved), position)
      }
      const malformed = display(5)
      malformed.rawApprovalOffsets = [-1]
      write.run(encodeSavedValue(malformed), 5)
      await store.prepareRawSlots(3, () => {})
      expect(decode).toHaveBeenCalledTimes(1)
      db.prepare('INSERT INTO history_raw_slots VALUES (?, ?)').run(
        4,
        encodeSavedValue(display(4).rawKeys)
      )
      db.exec(`
        UPDATE history_raw
          SET value = (SELECT value FROM history_raw WHERE position = 2)
          WHERE position = 6;
        DELETE FROM history_type;
        UPDATE history_type_mark SET position = 0;
      `)
    } finally {
      db.close()
    }
    decode.mockClear()
    expect(await store.ensureHistoryTypes()).toBe(true)
    expect(decode).toHaveBeenCalledTimes(4)
    expect(
      readTypeIndex(directory).filter(row => row['type'] === 'raw-approval')
    ).toEqual(
      [2, 4, 5, 6].map(position => ({
        type: 'raw-approval',
        position,
        offset: 1
      }))
    )
  } finally {
    store.close()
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
