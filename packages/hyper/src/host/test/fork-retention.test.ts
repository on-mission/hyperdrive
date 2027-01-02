import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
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
