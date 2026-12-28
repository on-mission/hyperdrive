import { tryit } from 'radash'
import type { HyperFailure } from '../../failure.js'
import { startAttached, stopProcess } from '../../platform/index.js'
import { drainAfterExit } from '../process-output.js'
import type { Connection } from './connection.js'
import { createConnection } from './connection.js'
import { codexProcessEnvironment } from './environment.js'
import { CodexFailure } from './failure.js'
import { createLineReader } from './frame.js'

const clientVersion = '0.0.0'

export type AppServer = {
  closed: Promise<HyperFailure>
  notify: Connection['notify']
  onFrame: Connection['onFrame']
  onNotification: Connection['onNotification']
  request: Connection['request']
  stop: () => Promise<void>
}

const textOf = (chunk: Buffer | string): string =>
  typeof chunk === 'string' ? chunk : chunk.toString('utf8')

export const openAppServer = async (input: {
  clientName: string
  executable: string
  home?: string
}): Promise<AppServer> => {
  const env = codexProcessEnvironment({
    clientName: input.clientName,
    ...(input.home === undefined ? {} : { home: input.home })
  })
  const running = await startAttached({
    argv: [
      input.executable,
      '--no-daemon',
      'app-server',
      '--listen',
      'stdio://'
    ],
    env
  }).catch((error: unknown) => {
    throw CodexFailure.thrown(
      'provider-unavailable',
      error instanceof Error && error.cause instanceof Error
        ? error.cause.message
        : error instanceof Error
          ? error.message
          : String(error),
      error instanceof Error ? (error.cause ?? error) : error
    )
  })
  const state: {
    stopped: boolean
    stopping: Promise<void> | null
    resolveClosed: (error: HyperFailure) => void
  } = {
    stopped: false,
    stopping: null,
    resolveClosed: () => undefined
  }
  const stderr: Buffer[] = []
  running.stderr.on('data', (chunk: Buffer | string) => {
    stderr.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  })
  const closed = new Promise<HyperFailure>(resolve => {
    state.resolveClosed = resolve
  })
  const connection = createConnection({
    send: frame => {
      running.stdin.write(frame)
    },
    onFail: error => {
      state.resolveClosed(error)
    }
  })
  // One stop for every caller. An abort and the probe's own cleanup both
  // wait until the process group is actually gone.
  const stop = (): Promise<void> => {
    if (state.stopping !== null) return state.stopping
    state.stopped = true
    state.stopping = (async () => {
      connection.fail(CodexFailure.thrown('cancelled', 'Codex stopped.'))
      // A pipe already ended or destroyed has nothing left to close.
      if (running.stdin.writable) running.stdin.end()
      // stopProcess forces the group itself when it cannot stop it cleanly.
      await tryit(() =>
        stopProcess({ pid: running.pid, start: null, exited: running.exited })
      )()
    })()
    return state.stopping
  }
  const reader = createLineReader()
  const unreadable = (cause: unknown): void => {
    connection.fail(
      CodexFailure.thrown(
        'provider-unavailable',
        cause instanceof RangeError
          ? `Codex response exceeded the runtime's string capacity: ${cause.message}`
          : 'Codex sent a response that could not be read.',
        cause
      )
    )
    void stop()
  }
  running.stdout.on('data', (chunk: Buffer | string) => {
    try {
      for (const line of reader.push(textOf(chunk))) connection.receive(line)
    } catch (cause) {
      unreadable(cause)
    }
  })
  running.stdout.on('end', () => {
    try {
      const rest = reader.rest()
      if (rest.trim().length !== 0) unreadable({ stdout: rest })
    } catch (cause) {
      unreadable(cause)
    }
  })
  running.stdin.on('error', () => {
    // A write after exit is reported by the process exit itself.
  })
  void drainAfterExit(running).then(({ status, signal }) => {
    if (state.stopped) return
    const output = Buffer.concat(stderr).toString()
    const exit =
      signal ?? (status === null ? 'unknown status' : `exit ${status}`)
    connection.fail(
      CodexFailure.thrown(
        'provider-unavailable',
        `Codex stopped unexpectedly (${exit}).${output.length === 0 ? '' : `\n${output}`}`,
        { status, signal, stderr: output }
      )
    )
  })
  return {
    closed,
    notify: connection.notify,
    onFrame: connection.onFrame,
    onNotification: connection.onNotification,
    request: connection.request,
    stop
  }
}

export const handshake = async (
  server: AppServer,
  clientName: string
): Promise<void> => {
  await server.request('initialize', {
    clientInfo: {
      name: clientName,
      title: clientName,
      version: clientVersion
    },
    capabilities: {
      experimentalApi: true,
      optOutNotificationMethods: ['turn/diff/updated']
    }
  })
  server.notify('initialized')
}
