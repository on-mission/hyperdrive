import type { RunningProcess } from '../platform/index.js'

/** Drain data already readable after exit, without waiting for inherited pipes. */
export const drainAfterExit = async (process: RunningProcess) => {
  let received = 0
  let bytes = 0
  const streams = [process.stdout, process.stderr]
  const onData = (chunk: Buffer | string) => {
    received++
    bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
  }
  for (const stream of streams) stream.on('data', onData)
  try {
    const exit = await process.exited
    bytes = 0
    for (const stream of streams) stream.resume()
    // The exit callback may itself run before this turn's check phase.
    await new Promise<void>(resolve => setImmediate(resolve))
    // Stop draining rather than wait forever on pipes held open by descendants.
    while (bytes <= 1024 * 1024) {
      const before = received
      await new Promise<void>(resolve => setImmediate(resolve))
      if (received === before) break
    }
    return exit
  } finally {
    for (const stream of streams) stream.off('data', onData)
  }
}
