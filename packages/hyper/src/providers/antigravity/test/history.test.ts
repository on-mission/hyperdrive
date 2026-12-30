import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const scanTrace = vi.hoisted(() => ({
  armHold: false,
  holdOnce: false,
  release: [] as Array<() => void>
}))

vi.mock('node:timers/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:timers/promises')>()
  return {
    ...actual,
    setImmediate: (...args: unknown[]) => {
      if (scanTrace.holdOnce && scanTrace.armHold) {
        scanTrace.armHold = false
        scanTrace.holdOnce = false
        return new Promise<void>(resolve => {
          scanTrace.release.push(resolve)
        })
      }
      return actual.setImmediate(...(args as []))
    }
  }
})

vi.mock('node:sqlite', async importOriginal => {
  const actual = await importOriginal<typeof import('node:sqlite')>()
  return {
    ...actual,
    DatabaseSync: class extends actual.DatabaseSync {
      override prepare(sql: string) {
        const statement = super.prepare(sql)
        return new Proxy(statement, {
          get(target, property, receiver) {
            if (property === 'all') {
              return (...args: unknown[]) => {
                const rows = target.all(...(args as []))
                if (Array.isArray(rows) && rows.length === 1024)
                  scanTrace.armHold = true
                return rows
              }
            }
            const value = Reflect.get(target, property, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      }
    }
  }
})

import type { HistoryRecordCache } from '../../../usage/history.js'
import { readAntigravityHistory } from '../history.js'

const fsTrace = vi.hoisted(() => ({
  stat: [] as string[],
  realpath: [] as string[],
  readdir: [] as string[],
  opendir: [] as string[],
  counts: new Map<string, number>(),
  afterStat: undefined as
    | ((path: string, nth: number) => Promise<void> | void)
    | undefined,
  afterReaddir: undefined as
    | ((path: string, names: readonly string[]) => Promise<void> | void)
    | undefined,
  rejectReaddir: undefined as ((path: string) => Error | undefined) | undefined,
  rejectStat: undefined as ((path: string) => Error | undefined) | undefined
}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async stat(path: string, opts?: { bigint?: false }) {
      const key = String(path)
      const rejected = fsTrace.rejectStat?.(key)
      if (rejected) throw rejected
      const result = await actual.stat(path, opts)
      fsTrace.stat.push(key)
      const nth = (fsTrace.counts.get(key) ?? 0) + 1
      fsTrace.counts.set(key, nth)
      await fsTrace.afterStat?.(key, nth)
      return result
    },
    async realpath(path: string) {
      fsTrace.realpath.push(String(path))
      return actual.realpath(path)
    },
    async readdir(path: string, opts?: { withFileTypes?: boolean }) {
      const key = String(path)
      fsTrace.readdir.push(key)
      const rejected = fsTrace.rejectReaddir?.(key)
      if (rejected) throw rejected
      const entries = await actual.readdir(
        path,
        opts as { withFileTypes: true }
      )
      const names = entries.map(entry =>
        typeof entry === 'string' ? entry : entry.name
      )
      await fsTrace.afterReaddir?.(key, names)
      return entries
    },
    async opendir(path: string) {
      fsTrace.opendir.push(String(path))
      return actual.opendir(path)
    }
  }
})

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
  fsTrace.stat.length = 0
  fsTrace.realpath.length = 0
  fsTrace.readdir.length = 0
  fsTrace.opendir.length = 0
  fsTrace.counts.clear()
  fsTrace.afterStat = undefined
  fsTrace.afterReaddir = undefined
  fsTrace.rejectReaddir = undefined
  fsTrace.rejectStat = undefined
  scanTrace.armHold = false
  scanTrace.holdOnce = false
  scanTrace.release.length = 0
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

const openDb = (name: string, directory = root) => {
  const db = new DatabaseSync(join(directory, `${name}.db`))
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
const writeSession = (name: string, directory = root) => {
  const db = openDb(name, directory)
  addGeneration(
    db,
    0,
    generation({
      usage: usage({ uncached: 10, output: 4, id11: name }),
      model: 'gemini-4-hydrogen',
      modelId: 1,
      seconds: 1_780_000_000
    })
  )
  db.close()
}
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

  test('a scratch read stats its own file and does not list the tree', async () => {
    await mkdir(join(root, 'more'), { recursive: true })
    const nested = openDb('decoy', join(root, 'more'))
    addGeneration(
      nested,
      0,
      generation({
        usage: usage({ uncached: 10, output: 4, id11: 'nested' }),
        model: 'gemini-4-hydrogen',
        modelId: 1,
        seconds: 1_780_000_000
      })
    )
    nested.close()
    const name = '11111111-1111-4111-8111-111111111111'
    const db = openDb(name)
    db.close()
    fsTrace.readdir.length = 0
    const result = await readAntigravityHistory({
      home: folder,
      scratchId: name,
      signal: new AbortController().signal
    })
    expect(result.records).toEqual([])
    expect(result.sources[0]).toMatchObject({ files: 1, failedFiles: 0 })
    expect(fsTrace.readdir).toEqual([])
  })

  test('a scratch file that changes during the read is not an empty result', async () => {
    await mkdir(root)
    const name = '11111111-1111-4111-8111-111111111111'
    const db = openDb(name)
    db.close()
    const canonical = realpathSync(join(root, `${name}.db`))
    fsTrace.afterStat = async (path, nth) => {
      if (path === canonical && nth === 2) {
        const later = new Date(Date.now() + 60_000)
        await utimes(canonical, later, later)
      }
    }
    await expect(
      readAntigravityHistory({
        home: folder,
        scratchId: name,
        signal: new AbortController().signal
      })
    ).rejects.toThrow(
      'The Antigravity scratch usage history changed while it was read. Its conversation was kept.'
    )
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

  test('an unchanged database keeps the same records and cache entry', async () => {
    await mkdir(root)
    const db = openDb('session-a')
    addGeneration(
      db,
      0,
      generation({
        usage: usage({ uncached: 10, output: 4, id11: 'main' }),
        model: 'gemini-4-hydrogen',
        modelId: 1,
        seconds: 1_780_000_000
      })
    )
    db.close()
    const first = await read()
    const stored = [...entries.entries()]
    const second = await read()
    expect(second.records).toEqual(first.records)
    expect(second.sources[0]).toMatchObject({
      files: 1,
      filesFromCache: 1
    })
    expect([...entries.entries()]).toEqual(stored)
  })

  test('a database rewritten while it is read is not cached', async () => {
    await mkdir(root)
    const db = openDb('session-a')
    addGeneration(
      db,
      0,
      generation({
        usage: usage({ uncached: 10, output: 4, id11: 'main' }),
        model: 'gemini-4-hydrogen',
        modelId: 1,
        seconds: 1_780_000_000
      })
    )
    db.close()
    const canonical = realpathSync(join(root, 'session-a.db'))
    fsTrace.afterStat = async (path, nth) => {
      if (path === canonical && nth === 2) {
        const later = new Date(Date.now() + 60_000)
        await utimes(canonical, later, later)
      }
    }
    const result = await read()
    expect(result.records.length).toBeGreaterThan(0)
    expect(result.sources[0]).toMatchObject({ files: 1, filesFromCache: 0 })
    expect(entries.has(canonical)).toBe(false)
  })

  test('a listed wal is part of the fingerprint', async () => {
    await mkdir(root)
    const db = openDb('session-a')
    addGeneration(
      db,
      0,
      generation({
        usage: usage({ uncached: 10, output: 4, id11: 'main' }),
        model: 'gemini-4-hydrogen',
        modelId: 1,
        seconds: 1_780_000_000
      })
    )
    db.close()
    const firstDb = realpathSync(join(root, 'session-a.db'))
    const wal = `${firstDb}-wal`
    await writeFile(wal, Buffer.alloc(8))
    const first = await read()
    const withWal = entries.get(firstDb)?.fingerprint
    expect(withWal).toContain('/8:')
    await writeFile(wal, Buffer.alloc(12))
    const changed = await read()
    expect(changed.records).toEqual(first.records)
    expect(changed.sources[0]).toMatchObject({ files: 1, filesFromCache: 0 })
    expect(entries.get(firstDb)?.fingerprint).toContain('/12:')
    expect(entries.get(firstDb)?.fingerprint).not.toBe(withWal)
  })

  test('a cache hit lists each directory once and does not stat a missing wal', async () => {
    await mkdir(join(root, 'more'), { recursive: true })
    const writeDb = (name: string) => {
      const db = openDb(name)
      addGeneration(
        db,
        0,
        generation({
          usage: usage({ uncached: 10, output: 4, id11: name }),
          model: 'gemini-4-hydrogen',
          modelId: 1,
          seconds: 1_780_000_000
        })
      )
      db.close()
    }
    writeDb('session-a')
    writeDb('more/session-b')
    const rootReal = realpathSync(root)
    const firstDb = realpathSync(join(root, 'session-a.db'))
    const nestedDb = realpathSync(join(root, 'more', 'session-b.db'))
    await read()
    fsTrace.stat.length = 0
    fsTrace.realpath.length = 0
    fsTrace.readdir.length = 0
    fsTrace.opendir.length = 0
    const hit = await read()
    expect(hit.sources[0]).toMatchObject({ files: 2, filesFromCache: 2 })
    expect(fsTrace.opendir).toEqual([])
    expect(fsTrace.readdir).toEqual([rootReal, join(rootReal, 'more')])
    expect(fsTrace.stat.filter(path => path === firstDb)).toEqual([firstDb])
    expect(fsTrace.stat.filter(path => path === nestedDb)).toEqual([nestedDb])
    expect(fsTrace.stat.filter(path => path.endsWith('.db-wal'))).toEqual([])
    expect(fsTrace.realpath.filter(path => path === firstDb)).toEqual([firstDb])
    expect(fsTrace.realpath.filter(path => path === nestedDb)).toEqual([
      nestedDb
    ])
  })

  test('an abort after a listing is the cancelled failure, unwrapped', async () => {
    await mkdir(root)
    writeSession('session-a')
    const controller = new AbortController()
    const rootReal = realpathSync(root)
    fsTrace.afterReaddir = (path, names) => {
      if (path === rootReal && names.some(name => name.endsWith('.db')))
        controller.abort()
    }
    await expect(
      readAntigravityHistory({
        home: folder,
        cache,
        signal: controller.signal
      })
    ).rejects.toMatchObject({
      name: 'HyperFailure',
      kind: 'cancelled',
      message: 'The usage history read was cancelled.'
    })
  })

  test('a listed root keeps files found before a directory disappears', async () => {
    await mkdir(join(root, 'later'), { recursive: true })
    writeSession('session-a')
    const rootReal = realpathSync(root)
    fsTrace.afterReaddir = async (path, names) => {
      if (path === rootReal && names.includes('later'))
        await rm(join(root, 'later'), { recursive: true, force: true })
    }
    const result = await read()
    expect(result.records.length).toBeGreaterThan(0)
    expect(result.sources[0]).toMatchObject({
      found: true,
      files: 1,
      unreadableFiles: 1
    })
  })

  test('a root that vanishes after it is listed is found and unreadable', async () => {
    await mkdir(root)
    writeSession('session-a')
    const rootReal = realpathSync(root)
    fsTrace.afterReaddir = async path => {
      if (path === rootReal) await rm(root, { recursive: true, force: true })
    }
    const result = await read()
    expect(result.sources[0]).toMatchObject({
      found: true,
      files: 0,
      unreadableFiles: 1
    })
  })

  test('a plain readdir or stat error is unreadable and the other files are still read', async () => {
    const other = join(folder, 'other')
    await mkdir(join(root, 'broken'), { recursive: true })
    await mkdir(other, { recursive: true })
    writeSession('session-ok')
    writeSession('session-bad')
    writeSession('session-other', other)
    vi.stubEnv('ANTIGRAVITY_DATA_DIR', `${root},${other}`)
    const rootReal = realpathSync(root)
    const badDb = realpathSync(join(root, 'session-bad.db'))
    fsTrace.rejectReaddir = path =>
      path === join(rootReal, 'broken')
        ? new Error('readdir failed')
        : undefined
    fsTrace.rejectStat = path =>
      path === badDb ? new Error('stat failed') : undefined
    const result = await read()
    expect(result.records.map(record => record.dedupeKey).sort()).toEqual([
      'antigravity:11:session-ok',
      'antigravity:11:session-other'
    ])
    expect(result.sources[0]).toMatchObject({
      found: true,
      files: 2,
      unreadableFiles: 2
    })
  })

  test('a writer commits while a batch of the same file is paused', async () => {
    await mkdir(root)
    const db = openDb('session-a')
    db.exec('PRAGMA journal_mode = DELETE')
    addGeneration(
      db,
      0,
      generation({
        usage: usage({ uncached: 10, output: 4, id11: 'kept' }),
        model: 'gemini-4-hydrogen',
        modelId: 1,
        seconds: 1_780_000_000
      })
    )
    const insert = db.prepare(
      'INSERT INTO gen_metadata (idx, data) VALUES (?, ?)'
    )
    const padding = new Uint8Array([0])
    db.exec('BEGIN')
    for (let row = 0; row < 1024; row++) insert.run(row + 1, padding)
    db.exec('COMMIT')
    db.close()
    const file = realpathSync(join(root, 'session-a.db'))
    scanTrace.holdOnce = true
    const reading = read()
    await vi.waitFor(() => {
      if (scanTrace.release.length === 0) throw new Error('still reading')
    })
    const writer = new DatabaseSync(file)
    writer.exec('PRAGMA busy_timeout = 0')
    writer.exec('BEGIN IMMEDIATE')
    writer.exec('CREATE TABLE writer_proof (n INTEGER)')
    writer.exec('INSERT INTO writer_proof (n) VALUES (1)')
    writer.exec('COMMIT')
    writer.close()
    const resume = scanTrace.release[0]
    if (resume === undefined) throw new Error('missing pause')
    resume()
    const result = await reading
    expect(result.records.map(record => record.dedupeKey)).toContain(
      'antigravity:11:kept'
    )
    const check = new DatabaseSync(file, { readOnly: true })
    expect(check.prepare('SELECT n FROM writer_proof').get()).toEqual({ n: 1 })
    check.close()
  })
})
