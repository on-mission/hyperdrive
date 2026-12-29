import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import { incarnation } from '../../test/fake-keeper.js'
import { fakeProvider, fixtureDefinition } from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'
import { type HistoryRecord, historyRecordReader } from '../../usage/history.js'
import { createScratch } from '../change/scratch.js'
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
    store.setInitialResume({ vendorSessionId: target })
  } finally {
    store.close()
  }

  // Its agent ended with the crash: there is no Keeper to connect to.
  connectKeeper.mockReset().mockResolvedValue(null)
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
    ]
  })
  try {
    const opened = await host.attach({ lockTimeoutMs: 100 })
    expect(opened.attached).toEqual([])
    expect(opened.scratches).toEqual([{ sessionId: scratchId, operationId }])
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
      expect(result).toEqual({ status: 'unidentified' })
      expect(deleteScratch).not.toHaveBeenCalled()
      expect(conversations.has(scratchVendorId)).toBe(true)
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

test('deletes a copy its agent names only while it stops', async () => {
  const directory = await mkdtemp(join(testTempRoot(), 'hyper-scratch-late-'))
  const settings = { folder: directory }
  const declaredTools = { tools: [], hash: 'none' }
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(scratchId, incarnation, settings, declaredTools)
  )
  await writeFile(join(directory, 'keeper.json'), '')
  const deleted: string[] = []
  type Args = Parameters<typeof createScratch>
  const context = {
    directory,
    nodeBinary: process.execPath,
    files: {
      root: () => directory,
      active: () => directory,
      withActive: (_id: string, read: (from: typeof store) => unknown) =>
        read(store)
    },
    gates: { isChanging: () => false, startChange() {}, endChange() {} },
    lifecycle: { phase: () => 'live' },
    roster: { get: () => ({ ready: true, commands: { notify() {} } }) },
    providerFor: () => ({
      ...fakeProvider(),
      deleteScratch: async (input: { vendorSessionId: string }) => {
        deleted.push(input.vendorSessionId)
        return 'deleted'
      }
    })
  } as unknown as Args[0]
  const stop: Args[2] = async () => {
    store.setInitialResume({ vendorSessionId: scratchVendorId })
  }
  try {
    store.stageCreation(
      { sessionId: scratchId, providerId: 'fake', settings, declaredTools },
      [],
      { operationId, incarnation, sourceVendorSessionId: sourceVendorId }
    )
    const deleteScratch = createScratch(context, {} as Args[1], stop)
    await expect(deleteScratch({ scratchId, operationId })).resolves.toEqual({
      status: 'deleted'
    })
    expect(deleted).toEqual([scratchVendorId])
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
