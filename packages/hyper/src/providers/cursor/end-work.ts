import type { EndRunningWork } from '../contract.js'
import { bytes, object, stdio } from './state.js'

/**
 * Asks the worker to cancel its runs before Hyper stops it. The SDK starts
 * shell commands in process groups of their own, which stopping the worker
 * does not reach; cancelling a run ends them.
 */
export const endRunningWork = (): EndRunningWork => {
  let rest = ''
  // The worker's `work-ended`, or the refusal of a worker launched before
  // it knew `end-work`: that one has no answer to wait for.
  const answers = (line: string): boolean => {
    let frame: Record<string, unknown>
    try {
      frame = object(JSON.parse(line))
    } catch {
      return false
    }
    return (
      frame['kind'] === 'work-ended' ||
      (frame['kind'] === 'error' &&
        typeof frame['message'] === 'string' &&
        frame['message'].startsWith('invalid command: kind:'))
    )
  }
  return {
    connection: stdio,
    bytes: bytes({ kind: 'end-work' }),
    ended(entry) {
      if (
        entry.kind !== 'bytes' ||
        entry.dir !== 'in' ||
        entry.connection !== stdio
      )
        return false
      const lines = (rest + Buffer.from(entry.bytes).toString('utf8')).split(
        '\n'
      )
      rest = lines.pop() ?? ''
      return lines.some(answers)
    }
  }
}
