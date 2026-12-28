import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { HistoryRecordCache } from '../../../usage/history.js'
import { readAntigravityHistory } from '../history.js'

const varint = (value: number): number[] => {
  const bytes: number[] = []
  do {
    const byte = value % 128
    value = Math.floor(value / 128)
    bytes.push(byte | (value > 0 ? 128 : 0))
  } while (value > 0)
  return bytes
}
const number = (field: number, value: number) => [
  ...varint(field * 8),
  ...varint(value)
]
const bytes = (field: number, value: readonly number[]) => [
  ...varint(field * 8 + 2),
  ...varint(value.length),
  ...value
]
const text = (field: number, value: string) =>
  bytes(field, [...Buffer.from(value)])
const stamp = (seconds: number, nanos = 0) => [
  ...number(1, seconds),
  ...number(2, nanos)
]
const usage = (input: {
  modelId?: number
  uncached?: number
  cacheWrite?: number
  cacheRead?: number
  output?: number
  reasoning?: number
  id11?: string
  id12?: string
  id7?: string
}) => [
  ...number(1, input.modelId ?? 0),
  ...number(2, input.uncached ?? 0),
  ...number(3, input.output ?? 0),
  ...number(4, input.cacheWrite ?? 0),
  ...number(5, input.cacheRead ?? 0),
  ...number(9, input.reasoning ?? 0),
  ...(input.id11 ? text(11, input.id11) : []),
  ...(input.id12 ? text(12, input.id12) : []),
  ...(input.id7 ? text(7, input.id7) : [])
]
const generation = (input: {
  usage?: number[]
  retry?: number[]
  model?: string
  modelId?: number
  seconds?: number
}) =>
  new Uint8Array(
    bytes(1, [
      ...(input.modelId ? number(3, input.modelId) : []),
      ...(input.usage ? bytes(4, input.usage) : []),
      ...(input.retry ? bytes(17, bytes(2, input.retry)) : []),
      ...(input.model ? text(19, input.model) : []),
      ...(input.seconds
        ? bytes(9, bytes(4, stamp(input.seconds, 250_000_000)))
        : [])
    ])
  )
const step = (input: {
  usage?: number[]
  retry?: number[]
  model?: string
  modelId?: number
  seconds?: number
}) =>
  new Uint8Array([
    ...(input.usage ? bytes(9, input.usage) : []),
    ...(input.retry ? bytes(28, bytes(2, input.retry)) : []),
    ...(input.model || input.modelId
      ? bytes(24, [
          ...(input.modelId ? number(1, input.modelId) : []),
          ...(input.model ? text(12, input.model) : [])
        ])
      : []),
    ...(input.seconds ? bytes(8, stamp(input.seconds)) : [])
  ])

const entries = new Map<
  string,
  { fingerprint: string; value: Parameters<HistoryRecordCache['set']>[2] }
>()
const cache: HistoryRecordCache = {
  get: (path, fingerprint) =>
    entries.get(path)?.fingerprint === fingerprint
      ? entries.get(path)?.value
      : undefined,
  set: (path, fingerprint, value) => {
    entries.set(path, { fingerprint, value })
  },
  delete: path => {
    entries.delete(path)
  },
  prune: remove => {
    for (const path of entries.keys()) if (remove(path)) entries.delete(path)
  }
}
let folder: string
let root: string
let originalPlatform: PropertyDescriptor | undefined

beforeEach(async () => {
  entries.clear()
  folder = await mkdtemp(join(tmpdir(), 'hyper-ag-history-'))
  root = join(folder, 'vendor')
  originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: 'linux'
  })
  vi.stubEnv('ANTIGRAVITY_DATA_DIR', root)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  if (originalPlatform)
    Object.defineProperty(process, 'platform', originalPlatform)
  await rm(folder, { recursive: true, force: true })
})

const openDb = (name: string) => {
  const db = new DatabaseSync(join(root, `${name}.db`))
  db.exec(
    'CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB, message_content TEXT); CREATE TABLE trajectory_metadata_blob (data BLOB)'
  )
  return db
}
const addGeneration = (db: DatabaseSync, idx: number, value: Uint8Array) =>
  db
    .prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)')
    .run(idx, value)
const addStep = (db: DatabaseSync, idx: number, value: Uint8Array) =>
  db
    .prepare(
      'INSERT INTO steps (idx, metadata, message_content) VALUES (?, ?, ?)'
    )
    .run(idx, value, 'PRIVATE_MESSAGE_SENTINEL')
const read = (since?: number) =>
  readAntigravityHistory({
    home: folder,
    cache,
    ...(since === undefined ? {} : { since })
  })

describe('Antigravity history metadata reader', () => {
  test('keeps token buckets, retry usage, model, and timestamp from metadata without message content', async () => {
    await mkdir(root)
    const db = openDb('session-a')
    addGeneration(
      db,
      0,
      generation({
        usage: usage({
          modelId: 1026,
          uncached: 100,
          cacheRead: 20,
          cacheWrite: 5,
          output: 40,
          reasoning: 10,
          id11: 'main'
        }),
        retry: usage({ modelId: 1026, uncached: 12, output: 3, id11: 'retry' }),
        model: 'Claude 4.6 Opus',
        seconds: 1_780_000_000
      })
    )
    addStep(
      db,
      0,
      step({
        usage: usage({
          modelId: 1026,
          uncached: 100,
          cacheRead: 20,
          cacheWrite: 5,
          output: 40,
          reasoning: 10,
          id11: 'main'
        })
      })
    )
    db.close()

    const result = await read()
    expect(result.records).toHaveLength(2)
    expect(result.sources[0]).toMatchObject({ records: 2, duplicates: 1 })
    expect(
      result.records.find(record => record.dedupeKey === 'antigravity:11:main')
    ).toMatchObject({
      model: 'claude-opus-4-6',
      timestampMs: 1_780_000_000_250,
      vendorSessionId: 'session-a',
      tokens: {
        input: 125,
        cachedRead: 20,
        cacheCreation: 5,
        cacheCreationExtended: 0,
        output: 40,
        reasoning: 10
      }
    })
    expect(
      result.records.find(record => record.dedupeKey === 'antigravity:11:retry')
        ?.tokens.input
    ).toBe(12)
    expect(JSON.stringify(result)).not.toContain('PRIVATE_MESSAGE_SENTINEL')
    expect((await read(1_780_000_000_251)).records).toEqual([])
  })

  test('deduplicates transitively across databases by opaque IDs while retaining independent token maxima', async () => {
    await mkdir(root)
    const a = openDb('a')
    addStep(
      a,
      0,
      step({
        usage: usage({ uncached: 10, cacheRead: 2, output: 4, id11: 'one' })
      })
    )
    a.close()
    const b = openDb('b')
    addStep(
      b,
      0,
      step({
        usage: usage({
          uncached: 12,
          cacheWrite: 3,
          output: 5,
          id11: 'one',
          id12: 'two'
        })
      })
    )
    b.close()
    const c = openDb('c')
    addStep(
      c,
      0,
      step({
        usage: usage({ uncached: 8, cacheRead: 7, output: 6, id12: 'two' })
      })
    )
    c.close()
    const result = await read()
    expect(result.records).toHaveLength(1)
    expect(result.sources[0]).toMatchObject({ duplicates: 2, records: 1 })
    expect(result.records[0]).toMatchObject({
      tokens: { input: 22, cachedRead: 7, cacheCreation: 3, output: 6 }
    })
  })

  test('counts a scratch database without usage tables as failed', async () => {
    await mkdir(root)
    const db = new DatabaseSync(join(root, 'scratch-a.db'))
    db.exec('CREATE TABLE renamed (data BLOB)')
    db.close()
    const result = await readAntigravityHistory({
      home: folder,
      scratchId: 'scratch-a',
      signal: new AbortController().signal
    })
    expect(result.records).toEqual([])
    expect(result.sources[0]).toMatchObject({ files: 1, failedFiles: 1 })
  })
})
