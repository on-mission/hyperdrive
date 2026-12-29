import type { JsonValue, SessionId } from '../../events/values.js'
import type { AnyProvider as Provider } from '../../providers/contract.js'
import type { Slot } from '../roster.js'
import { DurableSessionStore } from '../session-store.js'
import type { ChangeContext } from './context.js'
import type { ChangeDiagnostic } from './diagnostic.js'

/** Ends one agent and its Keeper. A null slot has only a Keeper to end. */
export const createTakeAway = ({
  processes,
  roster,
  providerFor,
  stopSignals
}: Pick<
  ChangeContext,
  'processes' | 'roster' | 'providerFor' | 'stopSignals'
>) => {
  // An agent this host is not driving is known only by its saved session.
  const savedProvider = (directory: string): Provider | undefined => {
    try {
      const store = DurableSessionStore.open<JsonValue>(directory)
      try {
        return providerFor(store.definition.providerId)
      } finally {
        store.close()
      }
    } catch {
      return undefined
    }
  }
  const stopKeeper = async (
    directory: string,
    sessionId: SessionId,
    driven: Provider | undefined,
    diagnostic?: ChangeDiagnostic
  ) => {
    const connecting = diagnostic?.('keeper-connect')
    let keeper: Awaited<ReturnType<typeof processes.connect>>
    try {
      keeper = await processes.connect(directory)
      connecting?.()
    } catch (error) {
      connecting?.('error', error)
      throw error
    }
    if (keeper === null) return
    try {
      // The provider ends what its agent is running before the agent stops.
      const provider = driven ?? savedProvider(directory)
      await stopSignals.wait(sessionId, signal =>
        processes.stop(keeper, diagnostic, provider, signal)
      )
    } finally {
      keeper.close()
    }
  }

  const end = async (
    directory: string,
    sessionId: SessionId,
    slot: Slot | null,
    diagnostic?: ChangeDiagnostic
  ): Promise<void> => {
    const live = slot === null ? undefined : roster.get(sessionId, slot)
    const driven =
      live === undefined
        ? undefined
        : providerFor(live.store.definition.providerId)
    let failure: { error: unknown } | undefined
    if (live !== undefined && slot !== null) {
      roster.remove(sessionId, slot)
      live.tools.cancelAll()
      const pump = diagnostic?.('pump-abort-settle')
      live.controller.abort()
      try {
        await live.result
        pump?.()
      } catch (error) {
        pump?.('error', error)
        failure = { error }
      } finally {
        try {
          live.dispose()
        } catch (error) {
          failure ??= { error }
        }
      }
    }
    try {
      await stopKeeper(directory, sessionId, driven, diagnostic)
    } catch (error) {
      if (failure === undefined) throw error
      throw new AggregateError(
        [failure.error, error],
        'Agent teardown and Keeper stop both failed.',
        { cause: failure.error }
      )
    }
    if (failure !== undefined) throw failure.error
  }

  const ending = new Map<string, Promise<void>>()
  /**
   * Closing the manager can end an agent while an unfinished restart cleans
   * it up. Two stops of one Keeper would take its lease from each other, so
   * they take turns: the later one finds what the earlier one left.
   */
  return (
    directory: string,
    sessionId: SessionId,
    slot: Slot | null = 'active',
    diagnostic?: ChangeDiagnostic
  ): Promise<void> => {
    const run = () => end(directory, sessionId, slot, diagnostic)
    const earlier = ending.get(directory)
    const turn = earlier === undefined ? run() : earlier.then(run, run)
    ending.set(directory, turn)
    const leave = () => {
      if (ending.get(directory) === turn) ending.delete(directory)
    }
    void turn.then(leave, leave)
    return turn
  }
}
export type TakeAway = ReturnType<typeof createTakeAway>
