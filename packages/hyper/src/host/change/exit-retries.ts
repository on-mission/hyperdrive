import type { Failure, SessionId } from '../../events/values.js'
import type { HostHooks } from '../agent/live.js'
import type { Lifecycle } from '../lifecycle.js'
import type { AttachOne } from './attach.js'

const longestWait = 60_000

type Retry = { cancelled: AbortController; reported: string }

const describe = ({ code, message }: Failure) => JSON.stringify([code, message])

/**
 * Agents that exited while Keeper still held rows no pump could read. Keeper
 * runs until they are saved, so this host attaches again until that works:
 * at once, then after waits that double up to a minute. An attachment, stop
 * or delete that a consumer asks for takes over, because it saves them too.
 */
export const createExitRetries = ({
  attachOne,
  lifecycle,
  onFailure
}: {
  attachOne: (id: SessionId, signal: AbortSignal) => Promise<AttachOne>
  lifecycle: Pick<Lifecycle, 'acceptsCommands' | 'hostSignal'>
  onFailure: HostHooks['onFailure']
}) => {
  const retries = new Map<SessionId, Retry>()

  const pause = (ms: number, signal: AbortSignal) =>
    new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })

  const cancel = (sessionId: SessionId): Retry | undefined => {
    const retry = retries.get(sessionId)
    retries.delete(sessionId)
    retry?.cancelled.abort()
    return retry
  }

  /** Whether this failure is news. While retrying, the same one is not. */
  const isNews = (sessionId: SessionId, failure: Failure): boolean => {
    const retry = retries.get(sessionId)
    const described = describe(failure)
    if (retry === undefined) return true
    const news = retry.reported !== described
    retry.reported = described
    return news
  }

  const run = async (sessionId: SessionId, retry: Retry): Promise<void> => {
    const { signal } = retry.cancelled
    for (let wait = 0; ; wait = Math.min(longestWait, wait * 2 || 1000)) {
      await pause(wait, signal)
      if (signal.aborted) return
      if (!lifecycle.acceptsCommands()) break
      const result = await attachOne(
        sessionId,
        AbortSignal.any([signal, lifecycle.hostSignal()])
      )
      if (signal.aborted) return
      if (result.state !== 'failed') break
      if (!isNews(sessionId, result.detail.failure)) continue
      try {
        onFailure?.(sessionId, result.detail.failure, result.detail)
      } catch {
        // An observer cannot end the retries.
      }
    }
    retries.delete(sessionId)
  }

  const start = (sessionId: SessionId, reported: string): void => {
    if (retries.has(sessionId)) return
    const retry = { cancelled: new AbortController(), reported }
    retries.set(sessionId, retry)
    void run(sessionId, retry)
  }

  return {
    isNews,
    /** Starts retrying, unless it already does. `failure` counts as reported. */
    start: (sessionId: SessionId, failure: Failure) =>
      start(sessionId, describe(failure)),
    cancel,
    cancelAll(): void {
      for (const sessionId of [...retries.keys()]) cancel(sessionId)
    },
    /** Ends an agent in place of the retries, which go on if that fails. */
    async takeOver<T>(sessionId: SessionId, end: () => Promise<T>): Promise<T> {
      const retry = cancel(sessionId)
      try {
        return await end()
      } catch (error) {
        if (retry !== undefined && lifecycle.acceptsCommands())
          start(sessionId, retry.reported)
        throw error
      }
    }
  }
}
export type ExitRetries = ReturnType<typeof createExitRetries>
