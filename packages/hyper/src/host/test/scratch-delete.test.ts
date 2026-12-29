import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import { FakeKeeper, incarnation } from '../../test/fake-keeper.js'
import {
  fakeProvider,
  fixtureDefinition,
  line
} from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'
import { type HistoryRecord, historyRecordReader } from '../../usage/history.js'
import { createKeeperHost } from '../host.js'
import { DurableSessionStore } from '../session-store.js'

const connectKeeper = vi.hoisted(() => vi.fn())
vi.mock('../../keeper/client.js', () => ({
  connectKeeper,
  spawnKeeper: vi.fn()
}))

const scratchId = 'scratch' as SessionId
const operationId = 'summary'
const sourceVendorId = 'source-vendor'
const scratchVendorId = 'scratch-vendor'

type Case = 'source ID' | 'restarted' | 'deleted'

const exercise = async (scenario: Case) => {
  const directory = await mkdtemp(join(testTempRoot(), 'hyper-scratch-delete-'))
  const path = join(directory, 'sessions', scratchId)
  const target = scenario === 'source ID' ? sourceVendorId : scratchVendorId
  const conversations = new Set([sourceVendorId, scratchVendorId])
  const deleteScratch = vi.fn(
    async ({
      vendorSessionId,
      preserveUsage
    }: {
      vendorSessionId: string
      preserveUsage: (records: readonly HistoryRecord[]) => Promise<void>
    }) => {
      // A vendor that saved no usage for the scratch has none to keep.
      await preserveUsage([])
      conversations.delete(vendorSessionId)
      return 'deleted' as const
    }
  )
  const settings = { folder: directory }
  const declaredTools = { tools: [], hash: 'none' }
  const definition = fixtureDefinition(
    scratchId,
    incarnation,
    settings,
    declaredTools
  )
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'vendor-session', handle: target }))

  const store = DurableSessionStore.create(path, definition)
  try {
    store.stageCreation(
      { sessionId: scratchId, providerId: 'fake', settings, declaredTools },
      [],
      {
        operationId,
        incarnation:
          scenario === 'restarted'
            ? ('earlier-incarnation' as Incarnation)
            : incarnation,
        sourceVendorSessionId: sourceVendorId
      }
    )
  } finally {
    store.close()
  }

  // The first connection supplies the record. In a successful deletion the
  // stopped stand-in has no Keeper left to reconnect to.
  connectKeeper
    .mockReset()
    .mockResolvedValueOnce({ ...keeper.connect(), close() {} })
    .mockResolvedValue(null)
  const onRequest = vi.fn()
  const host = createKeeperHost({
    directory,
    socketRoot: directory,
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    providers: [
      {
        ...fakeProvider(),
        deleteScratch,
        usageHistory: () =>
          historyRecordReader(async () => ({ records: [], sources: [] }))
      }
    ],
    onRequest
  })
  try {
    expect((await host.attach({ lockTimeoutMs: 100 })).attached).toEqual([
      scratchId
    ])
    const snapshot = host.sessionSnapshot({ sessionId: scratchId })
    expect(snapshot.agentGone).toBe(false)
    expect(snapshot.resume?.vendorSessionId).toBe(target)
    expect(snapshot.activeTurnId).toBeNull()
    expect(onRequest).toHaveBeenCalledTimes(0)
    const input = { scratchId, operationId }
    const result = await host.deleteScratch(input)
    if (scenario === 'deleted') {
      expect(result).toEqual({ status: scenario })
      expect(deleteScratch).toHaveBeenCalledExactlyOnceWith({
        vendorSessionId: scratchVendorId,
        nodeBinary: process.execPath,
        settings,
        preserveUsage: expect.any(Function)
      })
      await expect(host.deleteScratch(input)).resolves.toEqual(result)
      expect(deleteScratch).toHaveBeenCalledTimes(1)
      expect(conversations.has(scratchVendorId)).toBe(false)
      expect(existsSync(join(directory, 'deleted-sessions.jsonl'))).toBe(false)
    } else {
      expect(result).toMatchObject({ refused: { code: 'invalid-request' } })
      expect(deleteScratch).not.toHaveBeenCalled()
      expect(conversations.has(scratchVendorId)).toBe(true)
      expect(host.sessionSnapshot({ sessionId: scratchId }).agentGone).toBe(
        false
      )
    }
    expect(conversations.has(sourceVendorId)).toBe(true)
  } finally {
    await host.release()
    await rm(directory, { recursive: true, force: true })
  }
}

test.each<Case>(['source ID', 'restarted'])(
  'keeps a scratch conversation with evidence kind %s',
  exercise
)

test.each<Case>(['deleted'])(
  'deletes the precise scratch target once and repeats the saved %s result',
  exercise
)
