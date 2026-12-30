import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { Duplex } from 'node:stream'
import {
  beginStartup,
  startupSessionDirectoryId
} from '../host/startup-phases.js'
import { keeperLaunchKind } from '../platform/host.js'
import {
  type KeeperDescriptor,
  keeperDescriptorOf,
  keeperIdentityOf,
  sameStart
} from '../platform/keeper-process.js'
import type { KeeperPort, Lease } from './port.js'
import type {
  Descriptor,
  Identity,
  Reply,
  Request,
  SpawnInput,
  SpawnResult,
  WatchItem
} from './protocol.gen.js'
import {
  DESCRIPTOR_FORMAT_VERSION,
  MAX_HEADER_BYTES,
  MAX_SOCKET_PATH_BYTES,
  MAX_SPAWN_HEADER_BYTES,
  SPAWN_FORMAT_VERSION
} from './protocol.gen.js'
import type { ConnectionId, Seq } from './record.js'
import { KeeperRefusal } from './refusal.js'
import { startWindowsKeeper } from './windows-launch.js'
import type { KeeperMessage } from './wire.js'
import {
  decodeKeeperFrames,
  encodeKeeperFrame,
  encodeKeeperSpawnFrame
} from './wire.js'

type Frame = Record<string, unknown>

const send = async (stream: Duplex, message: KeeperMessage): Promise<void> => {
  await sendFrame(stream, encodeKeeperFrame(message))
}

const sendFrame = async (
  stream: Duplex,
  frame: readonly Buffer[]
): Promise<void> => {
  for (const bytes of frame) {
    await new Promise<void>((resolve, reject) => {
      stream.write(bytes, error => (error ? reject(error) : resolve()))
    })
  }
}

const socketAt = (path: string): Socket => {
  const socket = createConnection(path)
  // Reads surface socket errors through the async iterator, including a
  // disconnect between control requests when the iterator is suspended.
  socket.on('error', () => {})
  return socket
}

const expectType = <T extends { type: string }, K extends T['type']>(
  frame: Frame,
  type: K
): Extract<T, { type: K }> => {
  if (frame['type'] !== type)
    throw new Error(`Unexpected Keeper reply (expected ${type}).`)
  return frame as Extract<T, { type: K }>
}

const descriptorOf = (input: unknown): KeeperDescriptor => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Invalid Keeper descriptor.')
  }
  const value = input as Partial<Descriptor>
  if (
    value.formatVersion !== DESCRIPTOR_FORMAT_VERSION ||
    !Number.isSafeInteger(value.protocolVersion) ||
    typeof value.incarnation !== 'string' ||
    value.incarnation.length === 0 ||
    typeof value.keeperVersion !== 'string' ||
    typeof value.socketPath !== 'string' ||
    !isAbsolute(value.socketPath) ||
    value.socketPath.includes('\0') ||
    Buffer.byteLength(value.socketPath) > MAX_SOCKET_PATH_BYTES ||
    !Number.isSafeInteger(value.keeper?.pid) ||
    typeof value.keeper?.startedAt !== 'object' ||
    value.keeper.startedAt === null
  ) {
    throw new Error('Invalid Keeper descriptor.')
  }
  return keeperDescriptorOf(value as Descriptor)
}

/**
 * The address in a Keeper descriptor answered with another identity.
 * `otherKeeper` is true when a different Keeper process answered: the
 * address is derived from the pid, so the descriptor's Keeper has ended and
 * its pid now belongs to a newer Keeper (Windows reuses pids quickly).
 */
export class KeeperIdentityMismatch extends Error {
  readonly otherKeeper: boolean

  constructor(otherKeeper: boolean) {
    super('Keeper identity does not match its descriptor.')
    this.otherKeeper = otherKeeper
  }
}

export interface KeeperClient extends KeeperPort {
  readonly descriptor: KeeperDescriptor
  /** Close host connections. Keeper, its child, and accepted writes remain active. */
  close(reason?: unknown): void
  stop(lease: Lease, graceMs: number): Promise<void>
}

/** Connects to the Keeper this descriptor names, and to no other. */
export const openClient = async (
  descriptor: KeeperDescriptor,
  signal?: AbortSignal,
  sessionId?: string
): Promise<KeeperClient> => {
  signal?.throwIfAborted()
  const control = socketAt(descriptor.socketPath)
  const reader = decodeKeeperFrames(control)
  const watchers = new Set<() => void>()
  let requests = Promise.resolve()
  let closedBy: unknown
  const rpc = <K extends Reply['type']>(
    request: Request,
    expected: K
  ): Promise<Extract<Reply, { type: K }>> => {
    const result = requests.then(async () => {
      if (control.destroyed)
        throw closedBy ?? new Error('Keeper control connection is closed.')
      try {
        await send(control, request)
        const response = await reader.next()
        if (response.done) throw new Error('Keeper closed before replying.')
        if (response.value['type'] === 'refused') {
          throw new KeeperRefusal(
            expectType<Reply, 'refused'>(response.value, 'refused').refusal
          )
        }
        return expectType<Reply, K>(response.value, expected)
      } catch (error) {
        // Outside a structured refusal, the stream may have lost framing or
        // the reply. Do not let a later request consume that reply.
        if (!(error instanceof KeeperRefusal)) control.destroy()
        throw closedBy ?? error
      }
    })
    requests = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  const client: KeeperClient = {
    descriptor,
    async identify() {
      const identity = keeperIdentityOf(
        (await rpc({ type: 'identify' }, 'identity')).identity
      )
      if (
        identity.incarnation !== descriptor.incarnation ||
        identity.keeper.pid !== descriptor.keeper.pid ||
        !sameStart(identity.keeper.startedAt, descriptor.keeper.startedAt)
      ) {
        client.close()
        throw new KeeperIdentityMismatch(
          identity.incarnation !== descriptor.incarnation &&
            !sameStart(identity.keeper.startedAt, descriptor.keeper.startedAt)
        )
      }
      return identity
    },
    async acquire(epoch, protocolVersion) {
      await rpc({ type: 'acquire', epoch, protocolVersion }, 'ok')
      return { epoch }
    },
    watch(from: Seq): AsyncIterable<WatchItem> {
      return {
        [Symbol.asyncIterator]() {
          if (control.destroyed)
            throw new Error('Keeper control connection is closed.')
          const socket = socketAt(descriptor.socketPath)
          const frames = decodeKeeperFrames(socket)
          let done = false
          const close = (): void => {
            done = true
            watchers.delete(close)
            socket.destroy()
          }
          watchers.add(close)
          const start = send(socket, { type: 'watch', from })
          void start.catch(() => undefined)
          return {
            async next() {
              if (done) return { done: true, value: undefined }
              try {
                await start
                const frame = await frames.next()
                if (!frame.done && !done) {
                  const reply = expectType<Reply, 'watch'>(frame.value, 'watch')
                  return { done: false, value: reply.item }
                }
              } catch (error) {
                if (!done) {
                  close()
                  throw error
                }
              }
              close()
              return { done: true, value: undefined }
            },
            async return() {
              // Cancel the socket immediately, even while next() is awaiting input.
              close()
              return { done: true, value: undefined }
            }
          }
        }
      }
    },
    async write(lease, input) {
      const { receipt } = await rpc(
        { type: 'write', epoch: lease.epoch, ...input },
        'receipt'
      )
      return receipt
    },
    async note(lease, input) {
      const { seq } = await rpc(
        { type: 'note', epoch: lease.epoch, ...input },
        'noted'
      )
      return { seq }
    },
    async ack(lease, input) {
      await rpc({ type: 'ack', epoch: lease.epoch, ...input }, 'ok')
    },
    async release(lease) {
      await rpc({ type: 'release', epoch: lease.epoch }, 'ok')
    },
    async stop(lease, graceMs) {
      await rpc({ type: 'stop', epoch: lease.epoch, graceMs }, 'ok')
    },
    close(reason) {
      closedBy ??= reason
      for (const close of watchers) close()
      control.destroy()
    }
  }
  const abort = () => client.close()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const endConnect = beginStartup('keeper-connect', sessionId)
    try {
      await once(control, 'connect', signal === undefined ? {} : { signal })
    } finally {
      endConnect?.()
    }
    const endIdentify = beginStartup('keeper-identify', sessionId)
    try {
      await client.identify()
    } finally {
      endIdentify?.()
    }
    signal?.throwIfAborted()
    return client
  } catch (error) {
    client.close()
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

export const connectKeeper = async (
  sessionDirectory: string,
  signal?: AbortSignal
): Promise<KeeperClient | null> => {
  const sessionId = startupSessionDirectoryId(sessionDirectory)
  const endRead = beginStartup('keeper-connect', sessionId)
  let contents: string
  try {
    contents = await readFile(join(sessionDirectory, 'keeper.json'), 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return null
    throw error
  } finally {
    endRead?.()
  }
  return openClient(
    descriptorOf(JSON.parse(contents) as unknown),
    signal,
    sessionId
  )
}

type BootstrapFailure = Exclude<SpawnResult, { type: 'ready' }>

export class KeeperSpawnError extends Error {
  readonly result: BootstrapFailure

  constructor(result: BootstrapFailure) {
    super(result.message)
    this.result = result
  }
}

type StartedKeeper = {
  readonly bootstrap: Duplex
  /** Let this process exit without waiting for Keeper. */
  readonly release: () => void
}

const startUnixKeeper = async (
  keeperBinary: string
): Promise<StartedKeeper> => {
  // On Unix, Node/libuv creates a bidirectional socket pair for the extra
  // 'pipe'. The child inherits only /dev/null and that bootstrap endpoint.
  const child = spawn(keeperBinary, ['--bootstrap-fd', '3'], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe']
  })
  const bootstrap = child.stdio[3]
  const spawned = once(child, 'spawn')
  void spawned.catch(() => undefined)
  if (!(bootstrap instanceof Duplex)) {
    child.kill()
    child.unref()
    throw new Error('Keeper bootstrap socket is unavailable.')
  }
  bootstrap.on('error', () => {})
  try {
    await spawned
  } catch (error) {
    bootstrap.destroy()
    child.unref()
    throw error
  }
  return { bootstrap, release: () => child.unref() }
}

const bootstrapExchange = async (
  started: StartedKeeper,
  frame: readonly Buffer[],
  headerBytes: number
): Promise<KeeperDescriptor> => {
  const { bootstrap, release } = started
  try {
    await sendFrame(bootstrap, frame)
    const reply = await decodeKeeperFrames(bootstrap).next()
    if (reply.done) throw new Error('Keeper exited before bootstrap completed.')
    if (
      reply.value['type'] === 'exec-failed' ||
      reply.value['type'] === 'setup-failed'
    ) {
      throw new KeeperSpawnError(
        expectType<SpawnResult, BootstrapFailure['type']>(
          reply.value,
          reply.value['type']
        )
      )
    }
    return descriptorOf(
      expectType<SpawnResult, 'ready'>(reply.value, 'ready').descriptor
    )
  } catch (error) {
    if (
      headerBytes > MAX_HEADER_BYTES &&
      !(error instanceof KeeperSpawnError)
    ) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        `${detail} The launch header was ${headerBytes} bytes; Keeper builds before this spawn-header change accept up to ${MAX_HEADER_BYTES.toLocaleString('en-US')} bytes.`,
        { cause: error }
      )
    }
    throw error
  } finally {
    bootstrap.destroy()
    release()
  }
}

const startKeeper = async (keeperBinary: string): Promise<StartedKeeper> => {
  if (keeperLaunchKind() === 'fd') return startUnixKeeper(keeperBinary)
  const bootstrap = await startWindowsKeeper(keeperBinary)
  bootstrap.on('error', () => {})
  return { bootstrap, release: () => {} }
}

export const spawnKeeper = async (
  options: Omit<SpawnInput, 'formatVersion'> & {
    readonly keeperBinary: string
  }
): Promise<KeeperClient> => {
  const { keeperBinary, ...input } = options
  const request: SpawnInput = { ...input, formatVersion: SPAWN_FORMAT_VERSION }
  const headerBytes = Buffer.byteLength(JSON.stringify(request), 'utf8')
  if (headerBytes > MAX_SPAWN_HEADER_BYTES) {
    const environmentBytes = Buffer.byteLength(
      JSON.stringify(input.launch.env),
      'utf8'
    )
    const argumentBytes = Buffer.byteLength(
      JSON.stringify(input.launch.args),
      'utf8'
    )
    throw new Error(
      `The launch header is ${headerBytes} bytes (environment ${environmentBytes} bytes, arguments ${argumentBytes} bytes); this build of Keeper accepts up to ${MAX_SPAWN_HEADER_BYTES.toLocaleString('en-US')} bytes.`
    )
  }
  const frame = encodeKeeperSpawnFrame(request)
  const started = await startKeeper(keeperBinary)
  return openClient(
    await bootstrapExchange(started, frame, headerBytes),
    undefined,
    startupSessionDirectoryId(input.sessionDirectory)
  )
}
