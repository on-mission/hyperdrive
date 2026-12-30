import { createHash, hash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { serialize } from 'node:v8'
import { expect, onTestFinished, test } from 'vitest'
import { restoreTo } from '../../conversation/restore.js'
import { turns } from '../../conversation/test/history-fixture.js'
import type { PublicEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { grokProviderId } from '../../providers/grok-cli/provider-id.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import { createForkSource } from '../change/fork-source.js'
import { createSessionFiles } from '../files/session-files.js'
import { createSessionHistory } from '../files/session-history.js'
import type { PumpCommit } from '../pump.js'
import {
  chunkedRawHistory,
  literalRawHistory,
  RawHistoryCodec,
  rawHistoryGearHi,
  rawHistoryGearLo,
  rawHistoryWriteBudget
} from '../raw-history-codec.js'
import { encodeSavedValue } from '../saved-value.js'
import {
  DurableSessionStore,
  type HistoryEntry,
  type ReplacementPlan,
  sessionStoreVersion
} from '../session-store.js'

const md5Available = (() => {
  try {
    createHash('md5').update(Buffer.alloc(0)).digest()
    return true
  } catch {
    return false
  }
})()

test.skipIf(!md5Available)(
  'the embedded gear table matches the FastCDC MD5 table',
  () => {
    expect(rawHistoryGearHi).toHaveLength(256)
    expect(rawHistoryGearLo).toHaveLength(256)
    for (let index = 0; index < 256; index++) {
      const digest = createHash('md5').update(Buffer.alloc(64, index)).digest()
      expect(rawHistoryGearHi[index]).toBe(digest.readUInt32BE(0))
      expect(rawHistoryGearLo[index]).toBe(digest.readUInt32BE(4))
    }
  }
)

const temp = () => {
  const path = mkdtempSync(join(tmpdir(), 'hyper-raw-chunks-'))
  onTestFinished(() => rmSync(path, { recursive: true, force: true }))
  return path
}

const sqlite = <T>(directory: string, use: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  try {
    return use(db)
  } finally {
    db.close()
  }
}

const definition = {
  ...fixtureDefinition(
    sessionId,
    incarnation,
    { folder: '/fixture' },
    { tools: [], hash: 'fixture' }
  ),
  providerId: grokProviderId
}

const rawOf = (entries: readonly HistoryEntry<JsonValue>[]) =>
  entries.flatMap(entry => (entry.type === 'batch' ? entry.batch.raw : []))

const grown = (() => {
  let state = 123456
  return Array.from({ length: 65536 }, () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state & 255
  })
})()

const batch = (seq: number, length: number): PumpCommit<JsonValue> => ({
  savedSeq: seq,
  activeTurnId: null,
  resume: undefined,
  display: [],
  ends: [],
  raw: [
    {
      type: 'raw',
      key: `raw-${seq}` as SourceKey,
      at: seq,
      frame: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'helper\ud800',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'fixture-0007',
            status: seq % 2 === 0 ? 'in_progress' : 'completed',
            rawOutput: {
              type: 'Bash',
              output: grown.slice(0, length),
              output_for_prompt: 'a\\b\r\né'
            },
            content: [
              { type: 'content', content: { type: 'text', text: 'a\\b\r\né' } }
            ]
          }
        }
      }
    }
  ]
})

const rawRows = (db: DatabaseSync) =>
  db
    .prepare('SELECT position, value, codec FROM history_raw ORDER BY position')
    .all()

test('step 13 adds empty chunk storage without rewriting an existing raw row', async () => {
  const directory = temp()
  const store = DurableSessionStore.create(directory, definition)
  try {
    await store.commit(batch(1, 32))
  } finally {
    store.close()
  }
  const before = sqlite(directory, db => {
    const value = rawRows(db)[0]?.['value']
    db.exec(`
      DROP TABLE raw_history_chunk;
      ALTER TABLE history_raw DROP COLUMN codec;
      PRAGMA user_version = 12;
    `)
    return value
  })
  const migrated = DurableSessionStore.open(directory, { migrate: true })
  try {
    expect(rawOf(migrated.history())).toEqual(batch(1, 32).raw)
    sqlite(directory, db => {
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({
        user_version: sessionStoreVersion
      })
      expect(db.prepare('SELECT * FROM raw_history_chunk').all()).toEqual([])
      expect(rawRows(db)).toEqual([
        { position: 1, value: before, codec: literalRawHistory }
      ])
    })
  } finally {
    migrated.close()
  }
})

test('growing Grok prefixes share chunks and preserve saved bytes across reads, export, fork and restore', async () => {
  const directory = temp()
  const files = createSessionFiles({
    sessionsRoot: join(directory, 'sessions')
  })
  const path = files.root(sessionId)
  let store: DurableSessionStore<JsonValue> | undefined =
    DurableSessionStore.create(path, definition)
  const childId = 'raw-child' as SessionId
  const batches = Array.from({ length: 12 }, (_, i) =>
    batch(i + 1, i * 5000 + 32)
  )
  const transcript = turns(['Keep me', 'Restore me'])
  const display = transcript.map(event => ({
    type: 'event' as const,
    key: event.id as SourceKey,
    event
  }))
  batches[0] = { ...batch(1, 32), display }
  const last = batches[11]!
  batches[11] = {
    ...last,
    raw: [
      ...last.raw,
      {
        type: 'raw',
        key: 'raw-approval' as SourceKey,
        at: 12,
        frame: { type: 'approval.requested', approvalId: 'fixture-approval' }
      }
    ]
  }
  const expected = batches.flatMap(item => item.raw)
  try {
    for (const item of batches) await store!.commit(item)
    expect(rawOf(store!.history())).toEqual(expected)
    expect(rawOf(store!.historyRange(10, 12, true))).toEqual(expected.slice(10))
    expect(rawOf(store!.historyAt([2, 12], true))).toEqual([
      expected[1],
      ...expected.slice(11)
    ])
    expect(rawOf(store!.historySince({ incarnation, position: 11 }))).toEqual(
      expected.slice(11)
    )
    expect(rawOf(store!.history(false))).toEqual([])
    expect(store!.commits().flatMap(item => item.raw)).toEqual(expected)
    store!.close()
    store = undefined
    sqlite(path, db => {
      const codec = new RawHistoryCodec(db)
      const rows = rawRows(db)
      expect(rows[0]?.['codec']).toBe(literalRawHistory)
      expect(
        rows.slice(4).every(row => row['codec'] === chunkedRawHistory)
      ).toBe(true)
      const plain = batches.map(item => serialize(item.raw))
      expect(rows).toHaveLength(plain.length)
      for (const [index, row] of rows.entries())
        expect(
          Buffer.from(
            codec.decode(row['value'] as Uint8Array, row['codec'])
          ).equals(plain[index]!),
          `row ${index + 1}`
        ).toBe(true)
      const totalBytes = plain.reduce((total, bytes) => total + bytes.length, 0)
      const listBytes = rows
        .filter(row => row['codec'] === chunkedRawHistory)
        .reduce((total, row) => total + (row['value'] as Uint8Array).length, 0)
      const chunkBytes = Number(
        db
          .prepare('SELECT sum(length(value)) AS total FROM raw_history_chunk')
          .get()?.['total']
      )
      expect(listBytes).toBeLessThan(totalBytes / 100)
      expect(chunkBytes).toBeLessThan(totalBytes / 2)
    })
    store = DurableSessionStore.open<JsonValue>(path)

    const history = createSessionHistory(files)
    store!.close()
    store = undefined
    sqlite(path, db => {
      db.exec(
        'DELETE FROM history_type; UPDATE history_type_mark SET position = 0'
      )
    })
    store = DurableSessionStore.open<JsonValue>(path)
    const typed = await history.typedPages(history.snapshot(sessionId), [
      'raw-approval'
    ])
    expect(typed).toBeDefined()
    expect(rawOf(Array.from(typed ?? []).flat())).toEqual(batches[11]?.raw)
    const childDefinition = {
      ...definition,
      sessionId: childId,
      incarnation: 'child' as Incarnation
    }
    let child: DurableSessionStore<JsonValue> | undefined =
      DurableSessionStore.create(files.root(childId), childDefinition)
    try {
      const { seedEntries } = createForkSource({
        context: { files, history }
      } as never)
      const seedHistory = {
        sourceSessionId: sessionId,
        through: 'latest',
        marker: { type: 'fixture' }
      } as const
      const seed = seedEntries({
        seedHistory,
        sourceHistory: undefined,
        definition: childDefinition,
        incarnation: childDefinition.incarnation,
        resume: undefined
      })
      child!.stageCreation({ ...childDefinition, seedHistory }, seed)
      // Fork seeding has always serialized the decoded and possibly clipped batch again.
      const seedBytes = seed.flatMap(entry =>
        entry.type === 'batch' ? [serialize(entry.batch.raw)] : []
      )
      expect(rawOf(child!.history())).toEqual(expected)
      child!.close()
      child = undefined
      sqlite(files.root(childId), db => {
        const codec = new RawHistoryCodec(db)
        const rows = rawRows(db)
        expect(rows.some(row => row['codec'] === chunkedRawHistory)).toBe(true)
        expect(rows).toHaveLength(batches.length)
        for (const [index, row] of rows.entries())
          expect(
            Buffer.from(
              codec.decode(row['value'] as Uint8Array, row['codec'])
            ).equals(seedBytes[index]!),
            `seed row ${index + 1}`
          ).toBe(true)
      })
    } finally {
      child?.close()
    }

    const restored = 'restored' as Incarnation
    const restoredDefinition = { ...definition, incarnation: restored }
    const result = await restoreTo(
      {
        historySnapshot: history.snapshot,
        historyPages: history.pages,
        guardHistoryEpoch: history.guardEpoch,
        prepareHistory: async () => undefined,
        getConversationReplacement: ({ operationId }) =>
          store!
            .replacements()
            .find(plan => plan.input.operationId === operationId),
        continueConversationReplacement: async () => {
          throw Error('unexpected retry')
        },
        replaceConversation: async input => {
          DurableSessionStore.create(
            files.incarnation(sessionId, restored),
            restoredDefinition
          ).close()
          const plan: ReplacementPlan = {
            input,
            definition: restoredDefinition,
            step: 'committed',
            result: { from: incarnation, to: restored, status: 'confirmed' }
          }
          files.promoteReplacement(
            store!,
            plan,
            store!.historyRevision() + 1,
            true
          )
          return plan.result
        }
      },
      {
        sessionId,
        commandId: 'restore',
        at: { turnId: TurnId.nth(2) },
        handoff: ''
      }
    )
    expect(result).toMatchObject({ restoredMessageText: 'Restore me' })
    expect(rawOf(history.read({ sessionId, raw: true }).entries)).toEqual(
      expected
    )
  } finally {
    store?.close()
  }

  const reopened = DurableSessionStore.open(path)
  try {
    expect(rawOf(reopened.history())).toEqual(expected)
  } finally {
    reopened.close()
  }
  const manager = await createTestSessionManager({
    dataDirectory: directory,
    socketRoot: directory,
    keeperBinary: 'unused',
    providers: []
  })
  try {
    const json: string[] = []
    await manager.read({ sessionId, raw: true }, entry => {
      if (entry.type === 'raw') json.push(JSON.stringify(entry.frame))
    })
    expect(json.join('\n')).toBe(
      expected.map(item => JSON.stringify(item.frame)).join('\n')
    )
  } finally {
    await manager.close()
  }
  rmSync(path, { recursive: true })
  const independent = DurableSessionStore.open(files.root(childId))
  try {
    expect(rawOf(independent.history())).toEqual(expected)
  } finally {
    independent.close()
  }
})

test('the portable codec compares colliding chunks by bytes and reports missing or changed bytes', () => {
  const directory = temp()
  DurableSessionStore.create(directory, definition).close()
  sqlite(directory, db => {
    const codec = new RawHistoryCodec(db)
    const bytes = encodeSavedValue(batch(1, 50000).raw)
    db.exec('BEGIN')
    expect(codec.encode(bytes)).toBeUndefined()
    expect(codec.encode(Buffer.alloc(4 * 1024 * 1024 + 1))).toBeUndefined()
    const portable = encodeSavedValue({
      text: '☃\n' + '0'.repeat(100_000)
    })
    const portableList = codec.encode(portable)
    if (portableList === undefined)
      throw Error('expected a compact portable value')
    expect(
      Buffer.from(codec.decode(portableList, chunkedRawHistory)).equals(
        Buffer.from(portable)
      )
    ).toBe(true)
    // Populate collision buckets with incorrect bytes before encoding again.
    const primer = db.prepare(
      'INSERT INTO raw_history_chunk (digest, value) VALUES (?, ?)'
    )
    const repeat = Buffer.alloc(64 * 1024)
    const wrong = primer.run(
      hash('sha256', repeat.subarray(0, 16384), 'buffer'),
      Buffer.alloc(16384, 1)
    )
    const compact = codec.encode(repeat)
    if (compact === undefined) throw Error('expected a compact chunk list')
    expect(Buffer.from(codec.decode(compact, chunkedRawHistory))).toEqual(
      repeat
    )
    const id = compact.readBigUInt64LE(36)
    expect(id).not.toBe(BigInt(wrong.lastInsertRowid))
    const digestOf = db.prepare(
      'SELECT hex(digest) AS digest FROM raw_history_chunk WHERE id = ?'
    )
    expect(digestOf.get(id)).toEqual(digestOf.get(wrong.lastInsertRowid))
    db.prepare('UPDATE raw_history_chunk SET value = ? WHERE id = ?').run(
      Buffer.alloc(1024, 7),
      id
    )
    expect(() => codec.decode(compact, chunkedRawHistory)).toThrow(/checksum/)
    db.prepare('DELETE FROM raw_history_chunk WHERE id = ?').run(id)
    expect(() => codec.decode(compact, chunkedRawHistory)).toThrow(/Missing/)
    db.exec('ROLLBACK')
    expect(db.prepare('SELECT * FROM raw_history_chunk').all()).toEqual([])
  })
})

test('a failed history commit rolls back new chunks, the row and the saved position', async () => {
  const directory = temp()
  let store: DurableSessionStore<JsonValue> | undefined =
    DurableSessionStore.create(directory, definition)
  const fixture = new URL(
    '../../providers/grok-cli/test/fixtures/helper-one.jsonl',
    import.meta.url
  )
  const captured = JSON.parse(
    readFileSync(fixture, 'utf8').split('\n')[63] ?? '{}'
  ).line as string
  const withFixture = (seq: number, length: number): PumpCommit<JsonValue> => {
    const update = batch(1, length)
    return {
      ...update,
      savedSeq: seq,
      raw: [
        ...update.raw,
        {
          type: 'raw',
          at: 1,
          key: 'fixture-shared' as SourceKey,
          frame: JSON.parse(captured)
        },
        {
          type: 'raw',
          at: 2,
          key: 'fixture-repeat' as SourceKey,
          frame: { type: 'fixture-repeat', value: '0'.repeat(100_000) }
        }
      ]
    }
  }
  const earlier = withFixture(1, 32_000)
  const warmup = withFixture(2, 32_000)
  const rewarm = withFixture(3, 32_000)
  const sample = withFixture(4, 32_000)
  try {
    await store!.commit(earlier)
    store!.close()
    store = undefined
    sqlite(directory, db =>
      db.exec(`
      CREATE TRIGGER fail_raw_commit BEFORE INSERT ON history_raw
      WHEN NEW.codec = 1
      BEGIN SELECT RAISE(ABORT, 'injected raw write failure'); END;
    `)
    )
    store = DurableSessionStore.open<JsonValue>(directory)
    // Reopening clears the codec's in-memory literal sample. Warm it with an
    // identical raw batch so the following commit exercises chunk rollback.
    await store!.commit(warmup)
    await expect(store!.commit(sample)).rejects.toThrow(
      'injected raw write failure'
    )
    expect(rawOf(store!.history())).toEqual([...earlier.raw, ...warmup.raw])
    expect(store!.state().savedSeq).toBe(2)
    store!.close()
    store = undefined
    sqlite(directory, db => {
      expect(db.prepare('SELECT * FROM raw_history_chunk').all()).toEqual([])
      db.exec('DROP TRIGGER fail_raw_commit')
    })
    store = DurableSessionStore.open<JsonValue>(directory)
    await store!.commit(rewarm)
    await store!.commit(sample)
    expect(rawOf(store!.history())).toEqual([
      ...earlier.raw,
      ...warmup.raw,
      ...rewarm.raw,
      ...sample.raw
    ])
    store!.close()
    store = undefined
    sqlite(directory, db =>
      db.exec('DELETE FROM history_raw WHERE position < 4')
    )
    store = DurableSessionStore.open<JsonValue>(directory)
    expect(rawOf(store!.historyAt([4], true))).toEqual(sample.raw)
    store!.close()
    store = undefined
    sqlite(directory, db => db.exec('DELETE FROM raw_history_chunk'))
    store = DurableSessionStore.open<JsonValue>(directory)
    const damaged = store!.historyAt([4], true)[0]
    expect(damaged?.decodeIssues).toMatchObject([
      { part: 'raw', reason: 'Missing or invalid raw history chunk.' }
    ])
    expect(damaged && rawOf([damaged])).toEqual([])
  } finally {
    store?.close()
  }
})

test('only a raw read reports chunk damage when the row has valid raw slots', async () => {
  const root = temp()
  const path = join(root, 'sessions', sessionId)
  const store = DurableSessionStore.create(path, definition)
  try {
    await store.commit(batch(1, 32000))
    await store.commit(batch(2, 37000))
  } finally {
    store.close()
  }
  sqlite(path, db => {
    expect(rawRows(db)[1]?.['codec']).toBe(chunkedRawHistory)
    db.exec('DELETE FROM raw_history_chunk')
  })
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: '/nonexistent',
    providers: []
  })
  try {
    const read = async (raw: boolean) => {
      const entries: PublicEntry[] = []
      await manager.read({ sessionId, raw }, entry => {
        entries.push(entry)
      })
      return entries
    }
    expect(await read(false)).toEqual([])
    expect(await read(true)).toContainEqual(
      expect.objectContaining({
        type: 'raw',
        issue: expect.stringContaining('Missing or invalid raw history chunk.')
      })
    )
  } finally {
    await manager.close()
  }
})

test('cold large writes only probe a prefix and a fork seed shares one budget', () => {
  const directory = temp()
  const store = DurableSessionStore.create(directory, definition)
  try {
    sqlite(directory, db => {
      const codec = new RawHistoryCodec(db)
      const budget = rawHistoryWriteBudget()
      const before = budget.remaining
      const noisy = randomBytes(900 * 1024)
      db.exec('BEGIN')
      expect(
        codec.encode(Buffer.alloc(4 * 1024 * 1024), 1, budget)
      ).toBeUndefined()
      expect(budget.remaining).toBe(before)
      expect(codec.encode(noisy, 1, budget)).toBeUndefined()
      // Count work charged rather than wall time on a loaded test runner.
      expect(before - budget.remaining).toBe(64 * 1024)
      expect(
        db.prepare('SELECT count(*) AS total FROM raw_history_chunk').get()?.[
          'total'
        ]
      ).toBe(0)
      db.exec('ROLLBACK')
    })
    const seed: HistoryEntry<JsonValue>[] = Array.from(
      { length: 5 },
      (_, index) => ({
        incarnation,
        definition,
        resume: undefined,
        cursor: { entry: index + 1, eventIndex: null },
        type: 'batch',
        batch: {
          ...batch(index + 1, 0),
          raw: [
            {
              type: 'raw',
              key: `seed-${index}` as SourceKey,
              at: index,
              frame: {
                method: 'session/update',
                params: {
                  update: {
                    sessionUpdate: 'tool_call_update',
                    rawOutput: '0'.repeat(400_000)
                  }
                }
              }
            }
          ]
        }
      })
    )
    store.stageCreation(definition, seed)
    sqlite(directory, db => {
      expect(rawRows(db).map(row => row['codec'])).toEqual([
        chunkedRawHistory,
        chunkedRawHistory,
        literalRawHistory,
        literalRawHistory,
        literalRawHistory
      ])
    })
    expect(rawOf(store.history())).toEqual(rawOf(seed))
  } finally {
    store.close()
  }
})

test('prior literal scans count toward the shared transaction budget', () => {
  const directory = temp()
  DurableSessionStore.create(directory, definition).close()
  sqlite(directory, db => {
    const codec = new RawHistoryCodec(db)
    const budget = rawHistoryWriteBudget()
    const kib = 1024
    const sample = 64 * kib
    const rowSize = 260 * kib
    // Each row has enough in common to pass the prefix probe, but less than
    // the half-row match needed to turn its predecessor into chunk evidence.
    const prefix = randomBytes(80 * kib)
    const save = db.prepare(
      'INSERT INTO history_raw (position, value) VALUES (?, ?)'
    )
    const tried = (position: number) => {
      const bytes = Buffer.concat([
        prefix,
        randomBytes(rowSize - prefix.length)
      ])
      expect(codec.encode(bytes, position, budget)).toBeUndefined()
      save.run(position, bytes)
    }

    db.exec('BEGIN')
    tried(1)
    expect(budget.remaining).toBe(1024 * kib - sample)
    tried(2)
    const scanned = sample * 2 + rowSize * 2
    expect(budget.remaining).toBe(1024 * kib - scanned)
    tried(3)
    // The third row fits the probe and full scan, but its prior literal
    // does not fit the remaining budget.
    expect(budget.remaining).toBe(1024 * kib - scanned - sample - rowSize)
    expect(budget.remaining).toBeGreaterThanOrEqual(0)
    db.exec('ROLLBACK')
  })
})

const logBody = (() => {
  const lines: string[] = []
  for (let index = 0; index < 900; index++) {
    lines.push(
      `ok packages/core src/host/session.ts (${1000 + index}) mission/core:test ${'x'.repeat(12 + (index % 19))} id=${(index * 97) % 100000}\n`
    )
  }
  return Buffer.from(lines.join(''))
})()

const snapshot = (generation: number): Buffer => {
  const header = Buffer.alloc(64)
  Buffer.from(`stdio#0","in",${10000 + generation * 6}`).copy(header)
  const inserted = Buffer.alloc(120 + generation * 36)
  for (let index = 0; index < inserted.length; index++)
    inserted[index] = (0x40 + generation + index) & 255
  const tail = Buffer.alloc(240 + generation * 48)
  for (let index = 0; index < tail.length; index++)
    tail[index] = (generation * 31 + index * 17) & 255
  return Buffer.concat([header, inserted, logBody, tail])
}

const manifestIds = (manifest: Buffer): bigint[] => {
  const ids: bigint[] = []
  for (let offset = 36; offset < manifest.length; offset += 8)
    ids.push(manifest.readBigUInt64LE(offset))
  return ids
}

const sharedChunkBytes = (
  db: DatabaseSync,
  left: Buffer,
  right: Buffer
): number => {
  const lengths = new Map<bigint, number>()
  for (const row of db
    .prepare('SELECT id, length(value) AS bytes FROM raw_history_chunk')
    .all())
    lengths.set(BigInt(row['id'] as number), row['bytes'] as number)
  const count = (ids: readonly bigint[]) => {
    const seen = new Map<bigint, number>()
    for (const id of ids) seen.set(id, (seen.get(id) ?? 0) + 1)
    return seen
  }
  const rightCount = count(manifestIds(right))
  let shared = 0
  for (const [id, copies] of count(manifestIds(left))) {
    const length = lengths.get(id)
    if (length === undefined) throw Error(`missing chunk ${id}`)
    shared += Math.min(copies, rightCount.get(id) ?? 0) * length
  }
  return shared
}

test('an insertion near the front keeps the unchanged tail on the same cuts', () => {
  const directory = temp()
  DurableSessionStore.create(directory, definition).close()
  sqlite(directory, db => {
    const codec = new RawHistoryCodec(db)
    const save = db.prepare(
      'INSERT INTO history_raw (position, value, codec) VALUES (?, ?, 0)'
    )
    db.exec('BEGIN')
    const snaps = Array.from({ length: 6 }, (_, index) => snapshot(index))
    const encoded = snaps.map((bytes, index) => {
      const manifest = codec.encode(bytes, index + 1)
      if (manifest === undefined) save.run(index + 1, bytes)
      return manifest
    })
    expect(encoded[0]).toBeUndefined()
    const chunked = encoded.slice(1)
    expect(chunked.every(manifest => manifest !== undefined)).toBe(true)
    for (const [index, manifest] of chunked.entries()) {
      expect(
        Buffer.from(codec.decode(manifest!, chunkedRawHistory)).equals(
          snaps[index + 1]!
        )
      ).toBe(true)
      if (index === 0) continue
      const later = snaps[index + 1]!
      const shared = sharedChunkBytes(db, chunked[index - 1]!, manifest!)
      const unchanged = logBody.length / later.length
      expect(shared / later.length).toBeGreaterThan(unchanged - 0.12)
      expect(shared).toBeGreaterThan(logBody.length * 0.75)
    }
    db.exec('ROLLBACK')
  })
})

// The 0b3da74e reader. Decode checks the manifest and concatenates chunks.
// It does not cut the payload again, so a new cut still has to fit these
// limits: payload 8 KiB..4 MiB, each chunk 1..16 KiB, count <= ceil(length / 1 KiB).
const decodeAt0b3da74e = (db: DatabaseSync, bytes: Uint8Array): Buffer => {
  const manifest = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const headerBytes = 36
  const idBytes = 8
  if (
    manifest.length < headerBytes + idBytes ||
    (manifest.length - headerBytes) % idBytes !== 0
  )
    throw new Error('Invalid raw history chunk list.')
  const length = manifest.readUInt32LE()
  const count = (manifest.length - headerBytes) / idBytes
  if (
    length < 8192 ||
    length > 4 * 1024 * 1024 ||
    count > Math.ceil(length / 1024)
  )
    throw new Error('Invalid raw history chunk length.')
  const read = db.prepare(
    'SELECT value FROM raw_history_chunk WHERE id = ? AND length(value) BETWEEN 1 AND ?'
  )
  const value = Buffer.allocUnsafe(length)
  let written = 0
  for (let offset = headerBytes; offset < manifest.length; offset += idBytes) {
    const id = manifest.readBigUInt64LE(offset)
    if (id === 0n || id > 0x7fffffffffffffffn)
      throw new Error('Invalid raw history chunk id.')
    const chunk = read.get(id, 16_384)?.['value']
    if (
      !(chunk instanceof Uint8Array) ||
      chunk.length === 0 ||
      chunk.length > 16_384 ||
      written + chunk.length > length
    )
      throw new Error('Missing or invalid raw history chunk.')
    value.set(chunk, written)
    written += chunk.length
  }
  if (
    written !== length ||
    !hash('sha256', value, 'buffer').equals(manifest.subarray(4, headerBytes))
  )
    throw new Error('Raw history chunk checksum does not match.')
  return value
}

const legacyGear = new Uint32Array(256)
{
  let seed = 0x12345678
  for (let index = 0; index < legacyGear.length; index++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    legacyGear[index] = seed
  }
}

const legacySplit = (bytes: Buffer): Buffer[] => {
  const parts: Buffer[] = []
  let start = 0
  let rolling = 0
  for (let index = 0; index < bytes.length; index++) {
    rolling = (rolling << 1) + legacyGear[bytes[index]!]!
    const length = index + 1 - start
    if (length >= 1024 && (length === 16_384 || (rolling & 4095) === 0)) {
      parts.push(bytes.subarray(start, index + 1))
      start = index + 1
    }
  }
  if (start < bytes.length) parts.push(bytes.subarray(start))
  return parts
}

const legacyManifest = (db: DatabaseSync, payload: Buffer): Buffer => {
  const insert = db.prepare(
    'INSERT INTO raw_history_chunk (digest, value) VALUES (?, ?)'
  )
  const ids = legacySplit(payload).map(part =>
    BigInt(insert.run(hash('sha256', part, 'buffer'), part).lastInsertRowid)
  )
  const manifest = Buffer.alloc(36 + ids.length * 8)
  manifest.writeUInt32LE(payload.length)
  hash('sha256', payload, 'buffer').copy(manifest, 4)
  for (const [index, id] of ids.entries())
    manifest.writeBigUInt64LE(id, 36 + index * 8)
  return manifest
}

test('old-boundary and new-boundary chunks in one store both read exactly, including a 0b3da74e reader', () => {
  const directory = temp()
  DurableSessionStore.create(directory, definition).close()
  sqlite(directory, db => {
    const payload = snapshot(3)
    const codec = new RawHistoryCodec(db)
    db.exec('BEGIN')
    const oldList = legacyManifest(db, payload)
    db.prepare(
      'INSERT INTO history_raw (position, value, codec) VALUES (1, ?, 0)'
    ).run(payload)
    expect(codec.encode(payload, 1)).toBeUndefined()
    const fresh = codec.encode(payload, 2)
    if (fresh === undefined) throw Error('expected the new cuts to be stored')
    db.prepare(
      'INSERT INTO history_raw (position, value, codec) VALUES (2, ?, 1), (3, ?, 1)'
    ).run(fresh, oldList)
    const oldCuts = new Set(legacySplit(payload).map(part => part.length))
    const stored = db
      .prepare('SELECT length(value) AS bytes FROM raw_history_chunk')
      .all()
      .map(row => row['bytes'] as number)
    expect(stored.every(bytes => bytes >= 1 && bytes <= 16_384)).toBe(true)
    expect(oldCuts.has(16_384)).toBe(true)
    expect(stored.some(bytes => bytes !== 16_384)).toBe(true)
    for (const manifest of [fresh, oldList]) {
      const length = manifest.readUInt32LE()
      const count = (manifest.length - 36) / 8
      expect(count).toBeLessThanOrEqual(Math.ceil(length / 1024))
      expect(
        Buffer.from(codec.decode(manifest, chunkedRawHistory)).equals(payload)
      ).toBe(true)
      expect(decodeAt0b3da74e(db, manifest).equals(payload)).toBe(true)
    }
    db.exec('ROLLBACK')
  })
})
