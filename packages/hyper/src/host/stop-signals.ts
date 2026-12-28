import type { SessionId } from '../events/values.js'

/**
 * The signals of the calls now stopping agents. A consumer's signal says it
 * no longer waits for an agent to end its running work; the stop itself
 * always goes on. A call covers one session, or every session (null).
 */
export const createStopSignals = () => {
  const callers = new Set<{
    sessionId: SessionId | null
    signal: AbortSignal
  }>()
  const waits = new Set<{ sessionId: SessionId; controller: AbortController }>()
  const covers = (caller: SessionId | null, sessionId: SessionId) =>
    caller === null || caller === sessionId
  return {
    /** Runs a call that may stop agents, under the caller's signal. */
    async during<T>(
      sessionId: SessionId | null,
      signal: AbortSignal | undefined,
      work: () => Promise<T>
    ): Promise<T> {
      if (signal === undefined) return work()
      const caller = { sessionId, signal }
      const abort = () => {
        for (const wait of waits)
          if (covers(sessionId, wait.sessionId)) wait.controller.abort()
      }
      callers.add(caller)
      // A signal that aborted before it joined says so to the waits under way.
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      try {
        return await work()
      } finally {
        signal.removeEventListener('abort', abort)
        callers.delete(caller)
      }
    },
    /**
     * Runs one wait of a stop of `sessionId`. Its signal aborts when the
     * signal of any call covering the session aborts, or already has.
     */
    async wait<T>(
      sessionId: SessionId,
      work: (signal: AbortSignal) => Promise<T>
    ): Promise<T> {
      const wait = { sessionId, controller: new AbortController() }
      for (const caller of callers)
        if (covers(caller.sessionId, sessionId) && caller.signal.aborted)
          wait.controller.abort()
      waits.add(wait)
      try {
        return await work(wait.controller.signal)
      } finally {
        waits.delete(wait)
      }
    }
  }
}
export type StopSignals = ReturnType<typeof createStopSignals>
