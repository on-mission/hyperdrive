import type { Readable, Writable } from 'node:stream'
import { sum } from 'radash'

// How long output may trail the child's exit before the reader is released.
// A descendant can inherit the stdout pipe and hold it open after Claude
// exits. The number is the platform's: runShell's wait for output trailing
// an exit. This copy differs from runShell in one way it cannot close:
// runShell first checks whether a member of the process group is still
// running and stops the group instead of waiting; this bridge sees only a
// stream, so it always waits. Like runShell it destroys the child's stream
// at the bound. The rule belongs to the platform; this is a copy until the
// platform offers it.
const drainMs = 1_500

// Every chunk the stream holds now, without waiting for more.
const buffered = function* (stream: Readable): Generator<string | Uint8Array> {
  while (true) {
    const chunk: unknown = stream.read()
    if (chunk === null) return
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) yield chunk
  }
}

const sizeOf = (chunk: string | Uint8Array): number =>
  typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength

/**
 * How the SDK-facing stream was ended: the child's `end`; the child's
 * `close` without one; the bound after the exit; or a child stream that had
 * already ended when the bridge was attached. The counts are what that one
 * call wrote through from the child's buffer: sizes only, never content.
 */
export type ClaudeStdoutEnd = {
  cause: 'end' | 'close' | 'bound' | 'attached-ended'
  chunks: number
  bytes: number
}

/**
 * Claude's copy of the platform's "delivered output outlives the exit,
 * bounded" rule, for the child's stdout as the SDK reads it.
 */
export const ClaudeStdout = {
  /** The longest the SDK's stream stays open after the child's exit. */
  drainMs,
  /**
   * Feed the child's stdout to the SDK's stream. The SDK's stream ends when
   * the child's stdout ends or closes, or `drainMs` after `childExited()`.
   * Bytes the child's stream already holds are written through first in
   * every case, so the bound only cuts off output that never reached Hyper.
   * `ended` is told, at most once and only by the call that ends the SDK's
   * stream, which of those it was. It is for the record only. It runs in
   * the same synchronous step as the end and after it: no reader can observe
   * the end before a later tick, so what `ended` records is in place by
   * then, and a throw from it cannot stop the end.
   */
  bridge: (input: {
    child: Readable
    sdk: Writable
    ended?: (end: ClaudeStdoutEnd) => void
  }): { childExited: () => void } => {
    // Runs on `end`, on `close` and from the bound's timer, in any order and
    // more than once. A second call finds the pipe gone and the SDK's stream
    // ended, and does nothing. An SDK stream that is already ended or
    // destroyed is never written to: that write would raise its `error`.
    const finish = (cause: ClaudeStdoutEnd['cause']): void => {
      input.child.unpipe(input.sdk)
      if (input.sdk.destroyed || input.sdk.writableEnded) return
      // After `end` the child's stream holds nothing. After a `close`
      // without `end`, or at the bound, it can: the SDK's reader was behind.
      // Read one, write one, as before: Array.from maps each chunk as it is
      // read, so the sizes are a by-product of the same loop.
      const sizes = Array.from(buffered(input.child), chunk => {
        input.sdk.write(chunk)
        return sizeOf(chunk)
      })
      input.sdk.end()
      input.ended?.({ cause, chunks: sizes.length, bytes: sum(sizes) })
    }
    input.child.once('end', () => finish('end'))
    input.child.once('close', () => finish('close'))
    // startAttached can hand us a stream whose end was observed before this
    // bridge was attached. `pipe(..., { end: false })` will not end the SDK
    // stream in that case, so finish it here rather than waiting for exit's
    // bound.
    if (input.child.readableEnded || input.child.destroyed) {
      finish('attached-ended')
      return { childExited: () => undefined }
    }
    input.child.pipe(input.sdk, { end: false })
    return {
      childExited: () => {
        if (input.sdk.writableEnded) return
        setTimeout(() => {
          finish('bound')
          // Only here, never on the normal end. Whoever still holds the
          // pipe's write end gets a broken pipe instead of a reader that
          // never reads. On a stream that ended meanwhile this is a no-op,
          // and the `close` it raises re-enters `finish`, which does nothing.
          input.child.destroy()
        }, drainMs).unref()
      }
    }
  }
} as const
