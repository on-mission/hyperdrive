import type { Failure, SessionId } from '../../events/values.js'
import type { HostHooks } from '../agent/live.js'
import type { KeeperProcesses } from '../agent/process.js'
import { failure as failed } from '../failed.js'
import type { Lifecycle } from '../lifecycle.js'
import type { AttachOne } from './attach.js'

const longestWait = 60_000

type Work =
  /** Rows are still unsaved: attach again, which reads them. */
  | { kind: 'save' }
  /** Everything is saved and only the Keeper is left to stop. */
  | { kind: 'stop'; directory: string }
type Retry = {
  work: Work
  cancelled: AbortController
  /** The last failure the consumer was told about. */
  reported?: string
  /** The attempt in progress lost its Keeper, so another may work. */
  lost: boolean
}

const describe = ({ code, message }: Failure) => JSON.stringify([code, message])

/**
 * Agents that exited while this host could not finish with their Keeper. The
 * Keeper would run on without an agent, so the host tries again: at once,
 * then after waits that double up to a minute. Only a lost Keeper is worth
 * another try; any other failure would repeat. An attachment, stop or delete
 * that a consumer asks for takes over, because it does the same work.
 */
export const createExitRetries = ({
  attachOne,
  processes,
  lifecycle,
  onFailure
}: {
  attachOne: (id: SessionId, signal: AbortSignal) => Promise<AttachOne>
  processes: Pick<KeeperProcesses, 'exited' | 'stopEnded'>
  lifecycle: Pick<Lifecycle, 'acceptsCommands' | 'attachSignal' | 'hostSignal'>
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
    if (retry === undefined) return true
    const described = describe(failure)
    const news = retry.reported !== described
    retry.reported = described
    return news
  }

  const report: NonNullable<HostHooks['onFailure']> = (
    id,
    failure,
    context
  ) => {
    if (!isNews(id, failure)) return
    try {
      onFailure?.(id, failure, context)
    } catch {
      // An observer cannot end the retries.
    }
  }

  /**
   * Once the stop is sent, only a release takes its connection away: whoever
   * takes over waits for its reply, then for the Keeper to exit. A second stop
   * could lose its own reply to the first.
   */
  const stop = async (directory: string, signal: AbortSignal) => {
    await processes.exited(directory, signal)
    const failure = await processes.stopEnded(
      directory,
      signal,
      lifecycle.attachSignal()
    )
    if (failure !== null) throw failure.error
    await processes.exited(directory, signal)
  }

  /** Whether to try again. */
  const attempt = async (
    sessionId: SessionId,
    retry: Retry,
    signal: AbortSignal
  ): Promise<boolean> => {
    if (retry.work.kind === 'stop') {
      try {
        await stop(retry.work.directory, signal)
        return false
      } catch (error) {
        if (!signal.aborted)
          report(
            sessionId,
            failed('keeper-stop-failed', String(error)).failure,
            {
              error,
              options: []
            }
          )
        return true
      }
    }
    retry.lost = false
    const result = await attachOne(sessionId, signal)
    if (signal.aborted || result.state !== 'failed') return false
    report(sessionId, result.detail.failure, result.detail)
    return retry.lost || result.detail.failure.code === 'keeper-unavailable'
  }

  const run = async (sessionId: SessionId, retry: Retry): Promise<void> => {
    const cancelled = retry.cancelled.signal
    for (let wait = 0; ; wait = Math.min(longestWait, wait * 2 || 1000)) {
      await pause(wait, cancelled)
      if (cancelled.aborted) return
      if (!lifecycle.acceptsCommands()) break
      const signal = AbortSignal.any([cancelled, lifecycle.hostSignal()])
      const again = await attempt(sessionId, retry, signal)
      if (cancelled.aborted) return
      if (!again) break
    }
    retries.delete(sessionId)
  }

  const start = (sessionId: SessionId, work: Work, reported?: string): void => {
    cancel(sessionId)
    const retry: Retry = {
      work,
      cancelled: new AbortController(),
      lost: false,
      ...(reported === undefined ? {} : { reported })
    }
    retries.set(sessionId, retry)
    void run(sessionId, retry)
  }

  return {
    isNews,
    /**
     * A pump ended because it lost its Keeper. `unread`: the agent had
     * exited, and rows are still unsaved. `failure` counts as reported.
     */
    keeperLost(sessionId: SessionId, failure: Failure, unread: boolean): void {
      const retry = retries.get(sessionId)
      if (retry !== undefined) retry.lost = true
      else if (unread) start(sessionId, { kind: 'save' }, describe(failure))
    },
    /** The agent's record is saved, but its Keeper could not be stopped. */
    stopFailed: (sessionId: SessionId, directory: string): void =>
      start(sessionId, { kind: 'stop', directory }),
    /** An attachment worked, whoever asked for it. */
    saved(sessionId: SessionId): void {
      if (retries.get(sessionId)?.work.kind === 'save') cancel(sessionId)
    },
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
          start(sessionId, retry.work, retry.reported)
        throw error
      }
    }
  }
}
export type ExitRetries = ReturnType<typeof createExitRetries>
