import {
  appendFile,
  mkdir,
  mkdtemp,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { JsonValue } from '../../events/json.js'
import { foregroundRead } from '../../host/time-slice.js'
import type { HistoryRecordCache } from '../history.js'
import {
  type FileRecords,
  listNested,
  readRecordFiles
} from '../history-record-files.js'

/** Directories whose `readdir` fails with EACCES, on every platform. */
const blockedDirs = vi.hoisted(() => new Set<string>())

vi.mock('node:fs/promises', async () => {
  const actual =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return {
    ...actual,
    readdir: (path: unknown, options?: unknown) => {
      if (blockedDirs.has(String(path))) {
        const error = new Error('EACCES') as NodeJS.ErrnoException
        error.code = 'EACCES'
        return Promise.reject(error)
      }
      return actual.readdir(path as never, options as never)
    }
  }
})

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'record-files-'))
})
afterEach(async () => {
  blockedDirs.clear()
  await rm(root, { recursive: true, force: true })
})

const memoryCache = () => {
  const kept = new Map<string, { fingerprint: string; value: JsonValue }>()
  const cache: HistoryRecordCache = {
    get: (path, fingerprint) => {
      const found = kept.get(path)
      return found?.fingerprint === fingerprint ? found.value : undefined
    },
    set: (path, fingerprint, value) => kept.set(path, { fingerprint, value }),
    delete: path => kept.delete(path),
    prune: remove => {
      for (const path of kept.keys()) if (remove(path)) kept.delete(path)
    }
  }
  return { cache, kept }
}

const file = async (name: string) => {
  const folder = join(root, name)
  await mkdir(folder, { recursive: true })
  const path = join(folder, 'usage.json')
  await writeFile(path, '{}')
  return path
}

const empty: FileRecords = { records: [], malformed: 0 }

const read = (
  cache: HistoryRecordCache,
  onRead: (path: string) => Promise<void> = async () => undefined,
  signal: AbortSignal = new AbortController().signal
) =>
  readRecordFiles({
    provider: 'demo',
    folder: root,
    list: () => listNested(root, [null], 'usage.json'),
    fingerprint: async path => {
      const info = await stat(path)
      return `${info.size}:${info.mtimeMs}`
    },
    read: async path => {
      await onRead(path)
      return empty
    },
    signal,
    cache
  })

test('a file that changes during its read is not cached', async () => {
  const path = await file('a')
  const { cache, kept } = memoryCache()
  await read(cache, changed => appendFile(changed, ' '))
  expect(kept.has(path)).toBe(false)
  await read(cache)
  expect(kept.has(path)).toBe(true)
  const { sources } = await read(cache)
  expect(sources[0]?.filesFromCache).toBe(1)
})

test('a deleted file leaves the cache once the listing completes', async () => {
  const kept1 = await file('a')
  const gone = await file('b')
  const { cache, kept } = memoryCache()
  await read(cache)
  expect([...kept.keys()].sort()).toEqual([kept1, gone].sort())
  await rm(gone)
  const { sources } = await read(cache)
  expect([...kept.keys()]).toEqual([kept1])
  expect(sources[0]).toMatchObject({ files: 1, filesFromCache: 1 })
})

test('an unreadable workspace keeps only its own cached files', async () => {
  const stuck = await file(join('stuck', 'session'))
  const stay = await file(join('healthy', 'stay'))
  const gone = await file(join('healthy', 'gone'))
  const { cache, kept } = memoryCache()
  const listed = () =>
    readRecordFiles({
      provider: 'demo',
      folder: root,
      list: () => listNested(root, [null, null], 'usage.json'),
      fingerprint: async path => {
        const info = await stat(path)
        return `${info.size}:${info.mtimeMs}`
      },
      read: async () => empty,
      signal: new AbortController().signal,
      cache
    })
  await listed()
  expect([...kept.keys()].sort()).toEqual([stuck, stay, gone].sort())
  blockedDirs.add(join(root, 'stuck'))
  await rm(gone)
  const { sources } = await listed()
  expect(sources[0]?.unlistedFolders).toBeGreaterThan(0)
  expect([...kept.keys()].sort()).toEqual([stuck, stay].sort())
})

test('a read error after a successful stat is a failed file', async () => {
  const path = await file('a')
  const { cache } = memoryCache()
  const error = new Error('EACCES') as NodeJS.ErrnoException
  error.code = 'EACCES'
  const { sources } = await readRecordFiles({
    provider: 'demo',
    folder: root,
    list: async () => ({ files: [path], unlisted: 0, retain: [] }),
    fingerprint: async () => 'unused',
    direct: true,
    stamp: async () => ({ size: 1, mtimeMs: 1 }),
    read: async () => {
      throw error
    },
    signal: new AbortController().signal,
    cache
  })
  expect(sources[0]).toMatchObject({
    files: 1,
    unreadableFiles: 0,
    failedFiles: 1
  })
})

test('other work runs between cached files, and can cancel the read', async () => {
  await file('a')
  await file('b')
  const { cache } = memoryCache()
  await read(cache)
  const stop = new AbortController()
  const checked: string[] = []
  const slow: HistoryRecordCache = {
    ...cache,
    get: (path, fingerprint) => {
      checked.push(path)
      setImmediate(() => stop.abort())
      const started = performance.now()
      while (performance.now() - started < 12);
      return cache.get(path, fingerprint)
    }
  }
  await expect(read(slow, undefined, stop.signal)).rejects.toMatchObject({
    kind: 'cancelled'
  })
  expect(checked).toHaveLength(1)
})

test('a message read goes ahead of the check of cached files', async () => {
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await file(name)
  const { cache } = memoryCache()
  await read(cache)
  const work = (ms: number) => {
    const from = performance.now()
    while (performance.now() - from < ms);
  }
  let checked = 0
  const started = Promise.withResolvers<void>()
  const scan = read({
    ...cache,
    get: (path, fingerprint) => {
      checked++
      started.resolve()
      work(12)
      return cache.get(path, fingerprint)
    }
  })
  await started.promise
  const { turn } = foregroundRead()
  for (let step = 0; step < 30; step++) {
    work(1)
    await turn()
  }
  // At most the file that was already due when the read began.
  expect(checked).toBeLessThanOrEqual(2)
  await scan
  expect(checked).toBe(6)
})
