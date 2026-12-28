import { PassThrough } from 'node:stream'
import { HyperFailure } from '../../failure.js'
import { startAttached } from '../../platform/index.js'
import type { SignInOutcome } from '../index.js'
import {
  collectUrl,
  stopQuiet,
  waitForExit,
  writeLine
} from '../sign-in-process.js'
import { antigravityProcessEnvironment } from './environment.js'

// Runs an agy sign-in command (`agy acp --login`, or `agy login --no-browser`) as a plain process: its sign-in link, then the code the user pastes. agy reads the code from a plain pipe.

/** A running agy sign-in: its link, how to hand it the code, and how it ends. */
export type AntigravityCodeSignIn = {
  url: string
  finished: Promise<SignInOutcome>
  /** Everything agy printed, as-is, once it ends: on success its "Signed in as … (plan …)" line. */
  output: Promise<string>
  /** Writes the code to agy as given; agy decides whether it is right. */
  submit: (code: string) => Promise<void>
}

/** The first https link on a complete line; on the last line only once agy exited. A link ends at a control character (terminal hyperlinks). */
const readLink = (buffer: string, final: boolean): string | null => {
  const lines = buffer.split('\n')
  for (const line of final ? lines : lines.slice(0, -1)) {
    const match = /https:\/\/[^\s<>"'\p{Cc}]+/u.exec(line)
    if (match !== null) return match[0]
  }
  return null
}

const unreadable = (cause: unknown): HyperFailure =>
  new HyperFailure(
    'provider-unavailable',
    'Antigravity sent a sign-in response that could not be read.',
    { cause }
  )

export const startAntigravityCodeSignIn = async (input: {
  executable: string
  /** agy's arguments; `acp --login` when absent. */
  args?: readonly string[]
  signal: AbortSignal
  signedIn: (signal: AbortSignal) => Promise<boolean>
}): Promise<AntigravityCodeSignIn> => {
  const { signal } = input
  const cancel = new Promise<void>(resolve => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
  signal.throwIfAborted()
  const running = await startAttached({
    argv: [input.executable, ...(input.args ?? ['acp', '--login'])],
    env: antigravityProcessEnvironment()
  }).catch((error: unknown) => {
    throw new HyperFailure(
      'provider-unavailable',
      error instanceof Error && error.cause instanceof Error
        ? error.cause.message
        : 'Antigravity could not start signing in.',
      { cause: error }
    )
  })
  // agy's own words, from both streams, for the link and for a failure.
  const output = new PassThrough()
  const printed: Buffer[] = []
  output.on('data', (chunk: Buffer) => printed.push(chunk))
  for (const stream of [running.stdout, running.stderr]) {
    stream.on('error', () => undefined)
    stream.pipe(output, { end: false })
  }
  const evidence = async (status: number | null) => {
    await new Promise<void>(resolve => setImmediate(resolve))
    return { status, output: Buffer.concat(printed).toString() }
  }
  const stopWith = async (failure: Error): Promise<never> => {
    await stopQuiet(running)
    throw failure
  }
  const found = await collectUrl({
    stdout: output,
    exited: running.exited,
    cancel,
    readUrl: readLink,
    unreadable
  }).catch(stopWith)
  if (found.kind === 'cancelled') {
    return stopWith(new HyperFailure('cancelled', 'The sign-in was cancelled.'))
  }
  if (found.kind === 'exited') {
    const seen = await evidence(found.status)
    return stopWith(
      new HyperFailure(
        'provider-unavailable',
        `Antigravity did not start signing in.\n${seen.output}`,
        { cause: seen }
      )
    )
  }
  const finished = (async (): Promise<SignInOutcome> => {
    try {
      const completion = await waitForExit({ exited: running.exited, cancel })
      if (completion.kind === 'cancelled' || signal.aborted) return 'cancelled'
      const seen = await evidence(completion.status)
      if (completion.status !== 0) {
        throw new HyperFailure(
          'provider-unavailable',
          `Antigravity did not finish signing in (exit ${completion.status}).\n${seen.output}`,
          { cause: seen }
        )
      }
      if (!(await input.signedIn(signal))) {
        throw new HyperFailure(
          'provider-unavailable',
          'Antigravity did not confirm sign-in.',
          { cause: seen }
        )
      }
      return 'signed-in'
    } catch (error) {
      if (signal.aborted) return 'cancelled'
      throw error
    } finally {
      await stopQuiet(running)
    }
  })()
  return {
    url: found.url,
    finished,
    output: finished.then(
      async () => (await evidence(null)).output,
      async () => (await evidence(null)).output
    ),
    submit: value =>
      writeLine({
        stdin: running.stdin,
        value,
        unwritable: cause =>
          new HyperFailure(
            'provider-unavailable',
            'Antigravity could not receive the sign-in code.',
            { cause }
          )
      })
  }
}
