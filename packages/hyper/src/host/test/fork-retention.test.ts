import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { dataFolder } from '../../platform/data-folder.js'
import { incarnation } from '../../test/fake-keeper.js'
import { testTempRoot } from '../../test/temp-root.js'
import { type ForkReservation, ForkRetention } from '../fork-retention.js'
import { DurableSessionStore } from '../session-store.js'

test('recovery confirms a committed fork receipt after an opt-in version fence', () => {
  const root = mkdtempSync(join(testTempRoot(), 'retained-fork-'))
  const child = 'child' as SessionId
  const directory = join(root, child)
  const target = {
    sessionId: child,
    providerId: 'fake',
    bodyVersion: 1,
    incarnation,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  }
  const input = { ...target, operationId: 'fork' }
  let store = DurableSessionStore.create(directory, target)
  let ownership = new ForkRetention(root)
  const pending: ForkReservation = {
    operation: input.operationId,
    child,
    ranges: [{ storeId: 'store', generation: null, first: 1, last: 2, base: 0 }]
  }
  try {
    ownership.reserve(pending)
    ownership.reserve(pending)
    expect(() => ownership.reserve({ ...pending, ranges: [] })).toThrow()
    store.fenceRetainedHistory()
    store.fenceRetainedHistory()
    expect(() =>
      store.stageCreation(input, [], undefined, undefined, {
        ...pending,
        operation: 'another'
      })
    ).toThrow('disagrees with creation')
    expect(store.retainedForkReceipt()).toBeUndefined()
    store.stageCreation(input, [], undefined, undefined, pending)
    store.close()
    ownership.close()

    expect(() => DurableSessionStore.open(directory)).toThrow(
      'store version 16'
    )
    store = DurableSessionStore.open(directory, { retainedHistory: true })
    ownership = new ForkRetention(root)
    const receipt = vi.fn(() => store.retainedForkReceipt())
    const release = vi.fn()
    expect(ownership.recoverNext(receipt, release)).toBe(true)
    expect(receipt).toHaveBeenCalledWith(child)
    expect(release).not.toHaveBeenCalled()
    expect(ownership.recoverNext(receipt, release)).toBe(false)
  } finally {
    ownership.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('recovery releases missing receipts only after a successful lookup and release', () => {
  const root = mkdtempSync(join(testTempRoot(), 'retained-fork-'))
  const ownership = new ForkRetention(root)
  const pending = { operation: 'fork', child: 'child' as SessionId, ranges: [] }
  try {
    ownership.reserve(pending)
    const release = vi.fn()
    expect(() =>
      ownership.recoverNext(() => {
        throw new Error('store unavailable')
      }, release)
    ).toThrow('store unavailable')
    expect(release).not.toHaveBeenCalled()
    expect(() =>
      ownership.recoverNext(
        () => undefined,
        () => {
          throw new Error('pin busy')
        }
      )
    ).toThrow('pin busy')
    expect(ownership.recoverNext(() => undefined, release)).toBe(true)
    expect(release).toHaveBeenCalledExactlyOnceWith(pending)
    expect(ownership.recoverNext(() => undefined, release)).toBe(false)
  } finally {
    ownership.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('physical pins preserve sparse row, raw and binding preimages in the mutation transaction', () => {
  const directory = mkdtempSync(join(testTempRoot(), 'retained-preimage-'))
  const store = DurableSessionStore.create(directory, {
    sessionId: 'source' as SessionId,
    providerId: 'fake',
    bodyVersion: 1,
    incarnation,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  })
  store.fenceRetainedHistory()
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  const byte = (value: number) => Uint8Array.of(value)
  try {
    db.prepare("INSERT INTO history VALUES (?, ?, 'seed', NULL, ?)").run(
      1,
      incarnation,
      byte(1)
    )
    db.prepare("INSERT INTO history VALUES (?, ?, 'seed', NULL, ?)").run(
      3,
      incarnation,
      byte(3)
    )
    db.prepare(
      'INSERT INTO history_raw(position, value, codec) VALUES (1, ?, 0)'
    ).run(byte(5))
    const generation = store.historyGeneration()
    const range = {
      storeId: generation.id,
      generation: generation.rewrite,
      first: 1,
      last: 3,
      base: 0
    }
    store.pinRetainedRange('wide', range)
    store.pinRetainedRange('wide', range)
    store.pinRetainedRange('narrow', { ...range, first: 3 })
    db.exec(
      "BEGIN; UPDATE history SET value = x'ff' WHERE position = 1; ROLLBACK;"
    )
    expect(store.retainedHistoryPreimage('wide', 1)).toBeUndefined()

    const previousBinding = db
      .prepare('SELECT value FROM bindings WHERE id = ?')
      .get(incarnation)?.['value']
    db.exec(`
      BEGIN;
      UPDATE history SET value = x'aa' WHERE position = 1;
      UPDATE history_raw SET value = x'bb' WHERE position = 1;
      INSERT INTO history_raw(position, value, codec) VALUES (3, x'cc', 0);
      INSERT INTO history VALUES (2, '${incarnation}', 'seed', NULL, x'dd');
      DELETE FROM history WHERE position = 3;
      UPDATE bindings SET archived_resume = x'ee';
      INSERT INTO history VALUES (4, '${incarnation}', 'seed', NULL, x'ff');
      COMMIT;
    `)
    expect(store.retainedHistoryPreimage('wide', 1)).toMatchObject({
      display: byte(1),
      raw: byte(5),
      codec: 0
    })
    expect(store.retainedHistoryPreimage('wide', 2)).toMatchObject({
      display: null,
      raw: null
    })
    expect(store.retainedHistoryPreimage('narrow', 1)).toBeUndefined()
    for (const pin of ['wide', 'narrow']) {
      expect(store.retainedHistoryPreimage(pin, 3)).toMatchObject({
        display: byte(3),
        raw: null
      })
      expect(
        store.retainedMetadataPreimage(pin, 'bindings', incarnation)
      ).toMatchObject({ first: previousBinding, second: null })
      expect(store.retainedHistoryPreimage(pin, 4)).toBeUndefined()
    }
    expect(() => store.pinRetainedRange('late', range)).toThrow(
      'changed before'
    )
  } finally {
    db.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a retained store resumes a move and waits for actual open SQLite readers', async () => {
  const root = mkdtempSync(join(testTempRoot(), 'retained-move-'))
  const source = join(root, 'sessions', 'parent')
  const store = DurableSessionStore.create(source, {
    sessionId: 'parent' as SessionId,
    providerId: 'fake',
    bodyVersion: 1,
    incarnation,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  })
  store.fenceRetainedHistory()
  const generation = store.historyGeneration()
  store.close()
  const ownership = new ForkRetention(root)
  try {
    ownership.registerStore(generation.id, source)
    const fork = {
      operation: 'fork',
      child: 'child' as SessionId,
      ranges: [
        { storeId: generation.id, generation: null, first: 1, last: 1, base: 0 }
      ]
    }
    ownership.reserve(fork)
    const reader = ownership.openStore(generation.id)
    try {
      expect(reader.store.historyGeneration()).toEqual(generation)
      await expect(ownership.retainStore(generation.id)).resolves.toBe(false)
    } finally {
      reader.close()
    }

    const destination = dataFolder.retainedStore(root, generation.id)
    const registry = new DatabaseSync(dataFolder.forkRetention(root))
    try {
      registry
        .prepare(
          "UPDATE retained_store SET state = 'moving', destination = ? WHERE id = ?"
        )
        .run(relative(root, destination), generation.id)
      renameSync(source, destination)
    } finally {
      registry.close()
    }
    expect(() => ownership.openStore(generation.id)).toThrow('unavailable')
    await expect(ownership.retainStore(generation.id)).resolves.toBe(true)
    expect(existsSync(source)).toBe(false)
    await expect(ownership.collectStore(generation.id)).resolves.toBe(false)

    const retained = ownership.openStore(generation.id)
    ownership.forget(fork, () => undefined)
    try {
      expect(retained.store.historyGeneration()).toEqual(generation)
      await expect(ownership.collectStore(generation.id)).resolves.toBe(false)
    } finally {
      retained.close()
    }
    await expect(ownership.collectStore(generation.id)).resolves.toBe(true)
    expect(existsSync(destination)).toBe(false)
    await expect(ownership.collectStore(generation.id)).resolves.toBe(true)
  } finally {
    ownership.close()
    rmSync(root, { recursive: true, force: true })
  }
})
