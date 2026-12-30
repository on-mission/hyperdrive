/** Waits for work to settle, however it does. False when the signal aborts first. */
export const settledBefore = async (
  work: Promise<unknown>,
  signal: AbortSignal | undefined
): Promise<boolean> => {
  const aborted = Promise.withResolvers<false>()
  const abort = () => aborted.resolve(false)
  if (signal?.aborted) return false
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const settled = () => true
    return await Promise.race([work.then(settled, settled), aborted.promise])
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}
