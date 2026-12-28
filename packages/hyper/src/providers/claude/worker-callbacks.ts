/** Provider-private correlation for SDK callbacks held by the worker. */
export type ClaudeWorkerCallbackFrame =
  | { kind: 'post-compact'; value: unknown }
  | { kind: 'prompt-submit'; value: unknown }
  | { kind: 'stop-hook'; value: unknown }
  | { kind: 'callback'; id: string; name: string; input: unknown }
  | { kind: 'callback-cancelled'; id: string }
  | { kind: 'callback-result'; id: string; result: unknown }
  | { kind: 'callback-error'; id: string }

/**
 * Holds SDK callback promises in the worker. A replacement adapter answers the
 * original id; a cancelled callback cannot be answered or dispatched again.
 * The caller supplies ids unique for the lifetime of the worker.
 */
export const createClaudeWorkerCallbacks = (
  send: (frame: ClaudeWorkerCallbackFrame) => void
) => {
  const pending = new Map<
    string,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      dispose: () => void
    }
  >()
  const used = new Set<string>()
  let closed = false
  const take = (id: string) => {
    const call = pending.get(id)
    if (call !== undefined) {
      pending.delete(id)
      call.dispose()
    }
    return call
  }
  return {
    call(
      id: string,
      name: string,
      input: unknown,
      signal: AbortSignal
    ): Promise<unknown> {
      if (closed || used.has(id) || id.length === 0 || signal.aborted) {
        return Promise.reject(new Error('Claude callback unavailable.'))
      }
      used.add(id)
      return new Promise((resolve, reject) => {
        const abort = () => {
          const call = take(id)
          if (call === undefined) return
          try {
            send({ kind: 'callback-cancelled', id })
          } catch {
            /* The callback is still cancelled if delivery fails. */
          }
          call.reject(new Error('Claude callback cancelled.'))
        }
        pending.set(id, {
          resolve,
          reject,
          dispose: () => signal.removeEventListener('abort', abort)
        })
        signal.addEventListener('abort', abort, { once: true })
        try {
          send({ kind: 'callback', id, name, input })
        } catch (cause) {
          take(id)?.reject(
            cause instanceof Error ? cause : new Error(String(cause))
          )
        }
      })
    },
    answer(
      frame: Extract<
        ClaudeWorkerCallbackFrame,
        { kind: 'callback-result' | 'callback-error' }
      >
    ): boolean {
      const call = take(frame.id)
      if (call === undefined) return false
      if (frame.kind === 'callback-result') call.resolve(frame.result)
      else call.reject(new Error('Claude callback failed.'))
      return true
    },
    close(): void {
      if (closed) return
      closed = true
      for (const id of pending.keys())
        take(id)?.reject(new Error('Claude worker closed.'))
    }
  }
}
