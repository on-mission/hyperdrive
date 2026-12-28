import type { Readable, Writable } from 'node:stream'
import { tryit } from 'radash'
import { type RunningProcess, stopProcess } from '../platform/index.js'

// Waits on a vendor's login process: for its first sign-in link on stdout, or for its exit.

export type UrlWait =
  | { kind: 'url'; url: string }
  | { kind: 'exited'; status: number | null }
  | { kind: 'cancelled' }

export type ExitWait =
  | { kind: 'exited'; status: number | null }
  | { kind: 'cancelled' }

export const collectUrl = (input: {
  stdout: Readable
  exited: Promise<{ status: number | null }>
  cancel: Promise<void>
  /** The vendor's link in what it printed so far; `final` once it exited. */
  readUrl: (buffer: string, final: boolean) => string | null
  /** The failure for output that can't be read (the cause attached). */
  unreadable: (cause: unknown) => Error
}): Promise<UrlWait> =>
  new Promise((resolve, reject) => {
    const capture = { settled: false, buffer: '' }
    const finish = (value: UrlWait): void => {
      if (capture.settled) return
      capture.settled = true
      resolve(value)
    }
    input.stdout.on('data', (chunk: Buffer | string) => {
      if (capture.settled) return
      try {
        const piece = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        capture.buffer = `${capture.buffer}${piece}`
        const url = input.readUrl(capture.buffer, false)
        if (url !== null) finish({ kind: 'url', url })
      } catch (cause) {
        capture.settled = true
        reject(input.unreadable(cause))
      }
    })
    input.stdout.on('error', () => undefined)
    void input.exited.then(result => {
      if (capture.settled) return
      const url = input.readUrl(capture.buffer, true)
      if (url !== null) {
        finish({ kind: 'url', url })
        return
      }
      finish({ kind: 'exited', status: result.status })
    })
    void input.cancel.then(() => finish({ kind: 'cancelled' }))
  })

export const waitForExit = (input: {
  exited: Promise<{ status: number | null }>
  cancel: Promise<void>
}): Promise<ExitWait> =>
  new Promise(resolve => {
    const capture = { settled: false }
    const finish = (value: ExitWait): void => {
      if (capture.settled) return
      capture.settled = true
      resolve(value)
    }
    void input.exited.then(result =>
      finish({ kind: 'exited', status: result.status })
    )
    void input.cancel.then(() => finish({ kind: 'cancelled' }))
  })

/** Writes `value` and a newline to the vendor's stdin; resolves once written. */
export const writeLine = (input: {
  stdin: Writable
  value: string
  /** The failure for a write that did not happen (the cause attached). */
  unwritable: (cause: unknown) => Error
}): Promise<void> =>
  new Promise((resolve, reject) => {
    input.stdin.write(`${input.value}\n`, error => {
      if (error === null || error === undefined) resolve()
      else reject(input.unwritable(error))
    })
  })

/** Stops a held login process; a process already gone or a failed stop changes nothing. */
export const stopQuiet = async (
  running: RunningProcess | null
): Promise<void> => {
  if (running === null) return
  await tryit(() =>
    stopProcess({ pid: running.pid, start: null, exited: running.exited })
  )()
}
