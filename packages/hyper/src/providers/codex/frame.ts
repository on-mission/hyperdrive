import type { OutboundFrame } from './protocol.js'

export const encodeFrame = (value: OutboundFrame): string =>
  `${JSON.stringify(value)}\n`

/**
 * Splits a stream into lines as its pieces arrive. A line's pieces are
 * joined once, when it ends, so a long one costs no more than its length.
 */
export const createLineReader = () => {
  let pieces: string[] = []
  return {
    push(chunk: string): string[] {
      const lines: string[] = []
      const rest = chunk.split('\n')
      const last = rest.pop() ?? ''
      for (const piece of rest) {
        lines.push([...pieces, piece].join('').replace(/\r$/, ''))
        pieces = []
      }
      if (last.length > 0) pieces.push(last)
      return lines
    },
    /** What is held of a line that has not ended. */
    rest: (): string => pieces.join('')
  }
}
