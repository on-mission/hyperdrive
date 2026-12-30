import type { JsonValue, SessionId } from '../../events/values.js'
import type { AnyProvider as Provider } from '../../providers/contract.js'
import type { Slot } from '../roster.js'
import { DurableSessionStore } from '../session-store.js'
import type { ChangeContext } from './context.js'
import type { ChangeDiagnostic } from './diagnostic.js'

/** Ends one agent and its Keeper. A null slot has only a Keeper to end. */
export const createTakeAway = ({
  files,
  processes,
  roster,
  runner,
  providerFor,
  stopSignals
}: Pick<
  ChangeContext,
  'files' | 'processes' | 'roster' | 'runner' | 'providerFor' | 'stopSignals'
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
  const connect = async (directory: string, diagnostic?: ChangeDiagnostic) => {
    const connecting = diagnostic?.('keeper-connect')
    try {
      const keeper = await processes.connect(directory)
      connecting?.()
      return keeper
    } catch (error) {
      connecting?.('error', error)
      throw error
    }
  }

  return async (
    directory: string,
    sessionId: SessionId,
    slot: Slot | null = 'active',
    diagnostic?: ChangeDiagnostic
  ): Promise<void> => {
    const live = slot === null ? undefined : roster.get(sessionId, slot)
    const driven =
      live === undefined
        ? undefined
        : providerFor(live.store.definition.providerId)
    let connection: ReturnType<typeof connect> | undefined
    let failure: { error: unknown } | undefined
    if (live !== undefined && slot !== null) {
      roster.remove(sessionId, slot)
      live.tools.cancelAll()
      const pump = diagnostic?.('pump-abort-settle')
      // The agent's own connection closes at once, whatever it waits for. The
      // pump saves the rest over the connection that then stops the Keeper:
      // if that fails before everything is saved, the stop fails with it.
      connection = connect(directory, diagnostic)
      void connection.catch(() => undefined)
      live.lastKeeper = connection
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
      const keeper = await (connection ?? connect(directory, diagnostic))
      if (keeper !== null)
        try {
          const provider = driven ?? savedProvider(directory)
          // No pump did it: there was none, it had failed, or an earlier stop
          // lost its connection.
          if (provider !== undefined && live?.recordSaved !== true)
            await runner.saveRest({
              sessionId,
              directory,
              keeper,
              provider,
              visible: () =>
                live?.visible ?? files.active(sessionId) === directory
            })
          // The provider ends what its agent is running before the agent stops.
          await stopSignals.wait(sessionId, signal =>
            processes.stop(keeper, diagnostic, provider, signal)
          )
        } finally {
          keeper.close()
        }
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
}
export type TakeAway = ReturnType<typeof createTakeAway>
