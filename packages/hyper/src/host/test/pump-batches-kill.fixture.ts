// A child that runs a batched catch-up on a real store, and stops at a kill point.
// Usage: <directory> <killAt batch> <before|after> <settled|unsettled>
// The parent kills it there: this child never kills itself, since a
// self-SIGKILL is not reported as a signal on Windows.
import { registerHooks } from 'node:module'

// The sources import each other with .js names; this runs them as .ts.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith('.') &&
      specifier.endsWith('.js') &&
      !context.parentURL?.includes('/node_modules/')
    )
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context)
    return nextResolve(specifier, context)
  }
})
const { DurableSessionStore } = await import('../session-store.js')
const { keeperWith, runCatchUp } = await import('./pump-batches-rows.js')

const [directory, killAt, phase, settled] = process.argv.slice(2) as [
  string,
  string,
  'before' | 'after' | 'handoff' | 'drive',
  'settled' | 'unsettled'
]
const store = DurableSessionStore.open<never>(directory)
type KeyedBatch = { display: readonly { key: unknown }[] }
const keys = (batch: KeyedBatch) => batch.display.map(({ key }) => String(key))

// At the kill point: tell the parent, once that message is out, then wait. The
// child writes nothing more, so the parent's SIGKILL is what ends it.
const stopAtKillPoint = async (at: number): Promise<never> => {
  await new Promise<void>(resolve =>
    process.send?.({ type: 'kill-point', at }, () => resolve())
  )
  return new Promise<never>(() => {
    // Keep the process alive while the IPC marker is in flight.
    setInterval(() => undefined, 1000)
  })
}

if (phase === 'handoff') {
  await store.commit({
    savedSeq: 0,
    activeTurnId: null,
    starts: [{ turnId: 'one', commandId: 'replacement/handoff' }],
    display: [
      {
        type: 'event',
        vendorItemId: 'one.completed',
        key: 'one.completed' as never,
        event: {
          type: 'turn.completed',
          turnId: 'one',
          outcome: 'completed',
          at: 0
        }
      }
    ],
    raw: [],
    ends: [],
    resume: undefined
  })
  await stopAtKillPoint(1)
}

if (phase === 'drive') {
  const { driveCatchUp, driveRecord, transferHandoff } = await import(
    './pump-batches-drive.js'
  )
  let turns = 0
  await driveCatchUp(
    store,
    await driveRecord(),
    {
      onCommit: (_sessionId, batch) => {
        process.send?.({
          type: 'display',
          keys: keys(batch),
          completed: batch.display.flatMap(({ event }) =>
            event.type === 'turn.completed' ? [event['turnId']] : []
          )
        })
      },
      onSteer: () => {
        process.send?.({ type: 'steer' })
      },
      onAnswerFailure: (_sessionId, id) => {
        process.send?.({ type: 'disposition', id })
      }
    },
    {
      handoff: handoff => transferHandoff(handoff.text),
      committed: async (batch, live) => {
        for (const turnId of batch.completedTurns ?? []) {
          process.send?.({
            type: 'completion',
            turnId,
            saved: store.hasCompletedTurn(turnId),
            openSteers: live.steers.any(),
            openPrompt: live.prompts.has(`prompt-${turnId}`)
          })
          if (++turns === Number(killAt)) await stopAtKillPoint(turns)
        }
      }
    }
  )
}

let batches = 0
await runCatchUp(store, keeperWith(3000, settled === 'settled'), {
  batch: async () => {
    batches++
    // Stopped before the write: this batch is not saved. The kill-point message
    // arrives before the parent kills, so everything before it was reported.
    if (batches === Number(killAt) && phase === 'before')
      await stopAtKillPoint(batches)
  },
  saved: async batch => {
    // Reported only once the write is done, so the parent knows what was saved.
    process.send?.({
      type: 'saved',
      savedSeq: batch.savedSeq,
      keys: keys(batch)
    })
    if (batches === Number(killAt) && phase === 'after')
      await stopAtKillPoint(batches)
  }
}).result.catch(() => undefined)
