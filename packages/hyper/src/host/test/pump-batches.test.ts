import { expect, test, vi } from 'vitest'
import type { Seq, SourceKey } from '../../keeper/record.js'
import { FakeKeeper, incarnation, sessionId } from '../../test/fake-keeper.js'
import { fakeProvider, line } from '../../test/fake-provider.js'
import { CommandInbox } from '../commands.js'
import { MemorySessionLedger } from '../ledger.js'
import type { PumpBatch, PumpCommit } from '../pump.js'
import { pump } from '../pump.js'

const text = 'x'.repeat(200)
// The turn's completion is also a display row: that is what settles steers.
const completion = () =>
  line({
    type: 'event',
    item: 'turn-one-completed',
    text: '',
    event: { type: 'turn.completed', turnId: 'one' }
  })
// One turn of `count` output rows, ended at row `endAt` (or at the end).
const rows = (count: number, endAt?: number) => {
  const out: string[] = [line({ type: 'start', turn: 'one' })]
  for (let i = 0; i < count; i++) {
    if (endAt === i) {
      out.push(line({ type: 'end', turn: 'one', settled: true }))
      out.push(completion())
    }
    out.push(line({ type: 'event', item: `item-${i}`, text }))
  }
  if (endAt === undefined || endAt >= count) {
    out.push(line({ type: 'end', turn: 'one', settled: true }))
    out.push(completion())
  }
  return out
}

type Persisted = {
  savedSeq: Seq | null
  shownKeys: Set<SourceKey>
  finalizedItems: Set<string>
}
type Run = {
  notified: number[]
  batches: PumpBatch<null>[]
  commits: PumpCommit<null>[]
  settlements: string[]
}
const emptyRun = (): Run => ({
  notified: [],
  batches: [],
  commits: [],
  settlements: []
})
const freshStore = (): Persisted => ({
  savedSeq: null,
  shownKeys: new Set(),
  finalizedItems: new Set()
})

// Runs the pump over the keeper, saving into `persisted` the way a store would.
// `crashAt` fails the write of that batch number, and nothing of it is saved.
const run = async (
  keeper: FakeKeeper,
  into: Run,
  persisted: Persisted,
  crashAt?: number
) => {
  const controller = new AbortController()
  let writes = 0
  const result = pump({
    store: {
      replayFrom: { seq: 0, byteOffset: 0 },
      savedSeq: persisted.savedSeq,
      shownKeys: persisted.shownKeys,
      finalizedItems: persisted.finalizedItems
    },
    keeper: keeper.connect(),
    epoch: 1,
    agent: fakeProvider().agent,
    ledger: new MemorySessionLedger(),
    commands: new CommandInbox(),
    catchUpBatch: { rows: 1000, bytes: 512 * 1024 },
    start: {
      nodeBinary: process.execPath,
      mode: 'continue',
      sessionId,
      incarnation,
      body: null,
      folder: '/',
      settings: {},
      tools: { hash: '', tools: [] }
    },
    effects: {
      async saveBatch(batch: PumpBatch<null>) {
        if (crashAt !== undefined && ++writes === crashAt)
          throw new Error('crash during batch')
        into.batches.push(batch)
        for (const { key } of batch.display) persisted.shownKeys.add(key)
        persisted.savedSeq = batch.savedSeq
      },
      async commit(batch: PumpCommit<null>) {
        into.commits.push(batch)
        for (const { key } of batch.display) persisted.shownKeys.add(key)
        persisted.savedSeq = batch.savedSeq
      },
      notifySaved: (batch: PumpBatch<null>) => {
        into.notified.push(batch.savedSeq)
      },
      // Settlement effects: none may run before the final commit.
      steerResult: () => void into.settlements.push('steerResult'),
      forkResult: () => void into.settlements.push('forkResult'),
      commandsResult: () => void into.settlements.push('commandsResult'),
      settingsResult: () => void into.settlements.push('settingsResult'),
      hostToolsResult: () => void into.settlements.push('hostToolsResult'),
      openRequest: vi.fn(),
      closeRequest: vi.fn(),
      unknownWrite: vi.fn()
    } as never,
    onReady: () => {
      controller.abort()
    },
    signal: controller.signal
  })
  return { result, controller }
}

// Runs a catch-up until its final commit is saved, then stops it.
const catchUp = async (keeper: FakeKeeper, into: Run, persisted: Persisted) => {
  const { result } = await run(keeper, into, persisted)
  await result
}

const keysOf = (parts: readonly { display: readonly { key: unknown }[] }[]) =>
  parts.flatMap(part => part.display.map(({ key }) => String(key)))

test('catch-up saves in batches that settle nothing, and one final commit settles the turn', async () => {
  const keeper = new FakeKeeper()
  for (const row of rows(3000)) keeper.inbound(row)
  const got = emptyRun()
  await catchUp(keeper, got, freshStore())
  expect(got.batches.length).toBeGreaterThanOrEqual(3)
  // Subscribers hear about every batch, as they hear about every commit.
  expect(got.notified).toEqual(got.batches.map(batch => batch.savedSeq))
  for (const batch of got.batches) {
    expect(batch).not.toHaveProperty('ends')
    expect(batch).not.toHaveProperty('resume')
    expect(batch).not.toHaveProperty('completedTurns')
  }
  expect(got.commits).toHaveLength(1)
  expect(got.commits[0]!.completedTurns).toEqual(['one'])
  // Nothing settled before the final commit.
  expect(got.settlements).toEqual([])
  const keys = keysOf([...got.batches, ...got.commits])
  expect(new Set(keys).size).toBe(keys.length)
})

test('a turn end settles in a catch-up commit before later history batches', async () => {
  const keeper = new FakeKeeper()
  for (const row of rows(3000, 5)) keeper.inbound(row)
  const got = emptyRun()
  await catchUp(keeper, got, freshStore())
  expect(got.batches.length).toBeGreaterThan(0)
  expect(got.commits[0]?.completedTurns).toEqual(['one'])
  expect(got.commits[0]?.ends).toHaveLength(1)
  expect(got.batches[0]?.savedSeq).toBeGreaterThan(got.commits[0]!.savedSeq)
  expect(got.commits.flatMap(batch => batch.completedTurns ?? [])).toEqual([
    'one'
  ])
  expect(got.settlements).toEqual([])
})

test('a crash in the middle of a batched catch-up resumes from the last batch with nothing doubled', async () => {
  // Each run has its own Keeper with the same record, as a restart would.
  const keeperOf = () => {
    const keeper = new FakeKeeper()
    for (const row of rows(3000)) keeper.inbound(row)
    return keeper
  }
  const whole = emptyRun()
  await catchUp(keeperOf(), whole, freshStore())
  const wholeKeys = keysOf([...whole.batches, ...whole.commits])

  // The same catch-up, with the third batch's write failing.
  const persisted = freshStore()
  const first = emptyRun()
  const crashed = await run(keeperOf(), first, persisted, 3)
  // The failed write stops the catch-up and saves nothing more.
  await expect(crashed.result).rejects.toThrow('crash during batch')
  expect(first.batches).toHaveLength(2)
  expect(persisted.savedSeq).toBe(first.batches.at(-1)!.savedSeq)
  const savedKeys = keysOf(first.batches)

  // Restarted from what was saved: it saves the rest, and nothing twice.
  const again = emptyRun()
  await catchUp(keeperOf(), again, persisted)
  const afterKeys = keysOf([...again.batches, ...again.commits])
  const keys = [...savedKeys, ...afterKeys]
  expect(new Set(keys).size).toBe(keys.length)
  expect([...keys].sort()).toEqual([...wholeKeys].sort())
})

test('a completion with settled false uses the live commit before later history batches', async () => {
  // Output, then a turn that ends while its background work goes on, then more output.
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'start', turn: 'one' }))
  for (let i = 0; i < 3000; i++)
    keeper.inbound(line({ type: 'event', item: `item-${i}`, text }))
  keeper.inbound(line({ type: 'end', turn: 'one' }))
  keeper.inbound(completion())
  // More than a batch of rows after the completion.
  for (let i = 0; i < 1500; i++)
    keeper.inbound(line({ type: 'event', item: `late-${i}`, text }))
  const got = emptyRun()
  await catchUp(keeper, got, freshStore())
  // There are history-only batches on both sides of the full commit.
  expect(got.batches.length).toBeGreaterThanOrEqual(4)
  for (const batch of got.batches)
    expect(
      batch.display.some(event => event.event.type === 'turn.completed')
    ).toBe(false)
  expect(got.commits[0]?.completedTurns).toEqual(['one'])
  expect(got.commits[0]?.ends).toEqual([])
  expect(got.commits.flatMap(batch => batch.completedTurns ?? [])).toEqual([
    'one'
  ])
  expect(got.batches.at(-1)?.savedSeq).toBeGreaterThan(got.commits[0]!.savedSeq)
  expect(got.settlements).toEqual([])
})
