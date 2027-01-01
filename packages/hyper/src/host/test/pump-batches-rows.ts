import type { JsonValue } from '../../events/values.js'
import { FakeKeeper, incarnation, sessionId } from '../../test/fake-keeper.js'
import { fakeProvider, line } from '../../test/fake-provider.js'
import { CommandInbox } from '../commands.js'
import type { PumpBatch, PumpCommit } from '../pump.js'
import { pump } from '../pump.js'
import type { DurableSessionStore } from '../session-store.js'

const text = 'x'.repeat(200)
/**
 * One turn of `count` output rows, then its end and its completion as a display
 * row. `settled: false` is a turn that ends while its background work goes on.
 */
export const rows = (count: number, settled = true) => {
  const out: string[] = [line({ type: 'start', turn: 'one' })]
  for (let i = 0; i < count; i++)
    out.push(line({ type: 'event', item: `item-${i}`, text }))
  out.push(
    settled
      ? line({ type: 'end', turn: 'one', settled: true })
      : line({ type: 'end', turn: 'one' })
  )
  out.push(
    line({
      type: 'event',
      item: 'turn-one-completed',
      text: '',
      event: { type: 'turn.completed', turnId: 'one' }
    })
  )
  return out
}

export const keeperWith = (count: number, settled = true) => {
  const keeper = new FakeKeeper()
  for (const row of rows(count, settled)) keeper.inbound(row)
  return keeper
}

/**
 * Runs a catch-up over a real store, the way the drive does: the store's own
 * pump adapter, and its own commit for batches and for the final commit.
 */
export const runCatchUp = (
  store: DurableSessionStore<JsonValue>,
  keeper: FakeKeeper,
  hooks: {
    /** Before a batch is written. */
    batch?: (batch: PumpBatch<null>) => Promise<void> | void
    /** After a batch is written. */
    saved?: (batch: PumpBatch<null>) => Promise<void> | void
    commit?: (batch: PumpCommit<null>) => Promise<void> | void
  } = {}
) => {
  const controller = new AbortController()
  const result = pump({
    store: store.pumpStore(),
    keeper: keeper.connect(),
    epoch: 1,
    agent: fakeProvider().agent,
    ledger: store.ledger,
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
        await hooks.batch?.(batch)
        await store.commit({
          savedSeq: batch.savedSeq,
          activeTurnId: batch.activeTurnId,
          display: batch.display,
          raw: batch.raw,
          ...(batch.starts === undefined ? {} : { starts: batch.starts }),
          ends: [],
          resume: undefined,
          unconfirmedSteers: []
        })
        await hooks.saved?.(batch)
      },
      async commit(batch: PumpCommit<null>) {
        await hooks.commit?.(batch)
        await store.commit({ ...batch, unconfirmedSteers: [] })
      },
      openRequest: () => undefined,
      closeRequest: () => undefined,
      unknownWrite: () => undefined
    } as never,
    signal: controller.signal
  })
  return { result, controller }
}
