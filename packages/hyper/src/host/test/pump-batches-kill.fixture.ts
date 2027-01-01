// A child that runs a batched catch-up on a real store, and is killed on purpose.
// Usage: <directory> <killAt batch> <before|after>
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
  'before' | 'after',
  'settled' | 'unsettled'
]
const store = DurableSessionStore.open<never>(directory)
type KeyedBatch = { display: readonly { key: unknown }[] }
const keys = (batch: KeyedBatch) => batch.display.map(({ key }) => String(key))
const kill = (): void => {
  process.kill(process.pid, 'SIGKILL')
}
// Once the kill is requested the child waits, so it can write nothing more: the
// parent's SIGKILL is the only thing that ends it.
const waitForKill = (): Promise<never> => new Promise<never>(() => {})
let batches = 0
await runCatchUp(store, keeperWith(3000, settled === 'settled'), {
  batch: async () => {
    batches++
    // Dying before the write: this batch is not saved. The message must arrive
    // first, so the kill is made only once everything before it was reported.
    if (batches === Number(killAt) && phase === 'before') {
      await new Promise<void>(resolve =>
        process.send?.({ type: 'dying', before: batches }, () => resolve())
      )
      kill()
      await waitForKill()
    }
  },
  saved: async batch => {
    // Reported only once the write is done, so the parent knows what was saved.
    const message = {
      type: 'saved',
      savedSeq: batch.savedSeq,
      keys: keys(batch)
    }
    if (batches === Number(killAt) && phase === 'after') {
      process.send?.(message, kill)
      // Blocks the catch-up here: no later batch is written before the kill.
      await waitForKill()
    }
    process.send?.(message)
  }
}).result.catch(() => undefined)
