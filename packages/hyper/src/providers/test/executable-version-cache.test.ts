import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createExecutableVersionCache } from '../executable-version-cache.js'

const temp = { folder: '' }

beforeEach(async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  temp.folder = await mkdtemp(join(tmpdir(), 'hyper-version-cache-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(temp.folder, { recursive: true, force: true })
})

/** Writes a file at `name` in the test's folder with a fixed mtime. */
const executable = async (name: string, content: string): Promise<string> => {
  const path = join(temp.folder, name)
  await writeFile(path, content)
  await utimes(path, 100, 100)
  return path
}

/**
 * A read that returns the next value on every run, so how often the cache ran
 * it shows in the values the cache returns. It throws once drained.
 */
const readsFrom = (values: string[]) => {
  const queue = [...values]
  return async (): Promise<string> => {
    const next = queue.shift()
    if (next === undefined) throw new Error('read ran more often than expected')
    return next
  }
}

test('unchanged executable path and mtime reads once across repeated calls', async () => {
  const path = await executable('one', 'binary')
  const cache = createExecutableVersionCache<string>({ keep: () => true })
  const read = readsFrom(['1.0.0', '1.0.1'])
  const results = [
    await cache.read(path, read),
    await cache.read(path, read),
    await cache.read(path, read),
    await cache.read(path, read)
  ]
  expect(results).toEqual(['1.0.0', '1.0.0', '1.0.0', '1.0.0'])
})

test('mtime and path changes each trigger a new read', async () => {
  const one = await executable('one', 'binary')
  const two = await executable('two', 'binary')
  const cache = createExecutableVersionCache<string>({ keep: () => true })
  const read = readsFrom(['a', 'b', 'c'])
  const first = await cache.read(one, read)
  const second = await cache.read(one, read)
  await utimes(one, 200, 200)
  const afterMtimeChange = await cache.read(one, read)
  const otherPath = await cache.read(two, read)
  expect([first, second, afterMtimeChange, otherPath]).toEqual([
    'a',
    'a',
    'b',
    'c'
  ])
})

test('a throwing read is not cached', async () => {
  const path = await executable('one', 'binary')
  const cache = createExecutableVersionCache<string>({ keep: () => true })
  const queued = readsFrom(['1.0.0', '1.0.1'])
  const runs = { count: 0 }
  const read = async (): Promise<string> => {
    runs.count += 1
    if (runs.count === 1) throw new Error('failed')
    return queued()
  }
  await expect(cache.read(path, read)).rejects.toThrow('failed')
  expect(await cache.read(path, read)).toBe('1.0.0')
  expect(await cache.read(path, read)).toBe('1.0.0')
})

test('a read started before a refresh cannot overwrite its newer result', async () => {
  const path = await executable('one', 'binary')
  const cache = createExecutableVersionCache<string>({ keep: () => true })
  const pending: { resolve?: (value: string) => void } = {}
  const stale = new Promise<string>(resolve => {
    pending.resolve = resolve
  })
  const reading = cache.read(path, () => stale)
  expect(await cache.refresh(path, readsFrom(['fresh']))).toBe('fresh')
  pending.resolve?.('stale')
  expect(await reading).toBe('stale')
  expect(await cache.read(path, readsFrom([]))).toBe('fresh')
})
