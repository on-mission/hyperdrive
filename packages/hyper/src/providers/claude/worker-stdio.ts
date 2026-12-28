import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import type {
  HookEvent,
  Options,
  PermissionMode,
  SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { captureThrownError } from '../../failure.js'
import { processEnvironmentCopy } from '../../platform/index.js'
import { createMcpToolLookups } from './mcp-tools.js'
import { messageIterable, promptQueue } from './prompt-queue.js'
import type { ClaudeSdkModule } from './sdk-install.js'
import { startClaudeSdkWorker } from './sdk-worker.js'
import type { ClaudeWorkerCallbackFrame } from './worker-callbacks.js'
import { createClaudeWorkerSpawn } from './worker-spawn.js'

/** Preserve the SDK's structured error in the worker protocol. */
export const claudeErrorFrame = (cause: unknown) => {
  const error = captureThrownError(cause)
  const message =
    error !== null &&
    typeof error === 'object' &&
    !Array.isArray(error) &&
    typeof error['message'] === 'string'
      ? error['message']
      : String(cause)
  return { kind: 'error' as const, message, error }
}

const mcpReadValue = z.object({ server: z.string(), uri: z.string() })
const mcpCallValue = z.object({
  tool: z.string(),
  arguments: z.record(z.string(), z.json()).optional()
})

/**
 * Sends a control request the SDK types and has no method for (`mcp_call`
 * in 0.3.337), the way its own methods send theirs, and returns its answer.
 */
const controlRequest = async (
  query: object,
  request: { readonly subtype: string; readonly [key: string]: unknown }
): Promise<unknown> => {
  const send: unknown = Reflect.get(query, 'request')
  if (typeof send !== 'function')
    throw new Error(`This Claude Agent SDK cannot send ${request.subtype}.`)
  const reply: unknown = await Reflect.apply(send, query, [request])
  return typeof reply === 'object' && reply !== null && 'response' in reply
    ? reply.response
    : undefined
}

// One UTF-8 JSON value per line. Bytes are buffered before decoding so a
// multibyte character split across reads is never corrupted.
const hostTools = z.array(
  z.object({
    name: z.string(),
    description: z.string(),
    inputSchema: z.record(z.string(), z.json())
  })
)
const host = z.object({
  name: z.string().min(1),
  timeout: z.number().optional(),
  tools: hostTools
})
const command = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('start'),
    prompt: z.string().optional(),
    options: z.record(z.string(), z.json()).optional(),
    mcpServers: z
      .record(
        z.string(),
        z
          .object({
            command: z.string(),
            args: z.array(z.string()).optional(),
            type: z.literal('stdio').optional()
          })
          .strict()
      )
      .optional(),
    hooks: z
      .record(
        z.string(),
        z.array(
          z.object({
            matcher: z.string().optional(),
            timeout: z.number().optional(),
            hookCount: z.number().int().min(1).optional()
          })
        )
      )
      .optional(),
    host: host.optional()
  }),
  z.object({
    kind: z.literal('callback-result'),
    id: z.string(),
    name: z.string(),
    result: z.unknown()
  }),
  z.object({
    kind: z.literal('callback-error'),
    id: z.string(),
    name: z.string()
  }),
  z.object({
    kind: z.literal('input'),
    message: z
      .object({
        type: z.literal('user'),
        message: z.json(),
        parent_tool_use_id: z.string().nullable()
      })
      .catchall(z.json())
  }),
  z.object({ kind: z.literal('end-input') }),
  z.object({
    kind: z.literal('set-host-tools'),
    id: z.string().min(1),
    tools: hostTools
  }),
  z.object({
    kind: z.literal('fork'),
    id: z.string().min(1),
    sessionId: z.string().min(1),
    dir: z.string().min(1),
    upToMessageId: z.string().min(1).optional()
  }),
  z.object({
    kind: z.literal('control'),
    id: z.string().min(1),
    method: z.enum([
      'initializationResult',
      'supportedCommands',
      'interrupt',
      'setModel',
      'setPermissionMode',
      'applyFlagSettings',
      'setMcpServers',
      'mcpReadResource',
      'mcpCall',
      'stopTask',
      'getTaskOutput'
    ]),
    value: z.json().optional()
  }),
  z.object({
    kind: z.literal('process-recorded'),
    id: z.string(),
    accepted: z.boolean()
  }),
  z.object({ kind: z.literal('close') })
])

/** Provider-private worker protocol; no provider policy or event projection. */
export const serveClaudeWorker = (input: {
  stdin: Readable
  stdout: Writable
  sdk: Pick<ClaudeSdkModule, 'query' | 'createSdkMcpServer'> &
    Partial<Pick<ClaudeSdkModule, 'forkSession'>>
  executable?: string | undefined
  mcpEnvironment?: Readonly<Record<string, Record<string, string>>>
}) => {
  const outstanding = new Map<string, string>()
  const completed = new Map<string, 'cancelled' | 'accepted'>()
  const records = new Map<
    string,
    { resolve: () => void; reject: (reason: Error) => void }
  >()
  const controls = new Set<string>()
  let selectionControls: Promise<void> = Promise.resolve()
  let toolChanges: Promise<void> = Promise.resolve()
  const queue = promptQueue()
  let buffered = Buffer.alloc(0)
  let worker: ReturnType<typeof startClaudeSdkWorker> | null = null
  let state: 'new' | 'running' | 'closed' = 'new'
  let streaming = false
  const send = (value: unknown) => {
    const encoded = Buffer.from(`${JSON.stringify(value)}\n`)
    input.stdout.write(encoded)
  }
  const error = (cause: unknown) => {
    try {
      send(claudeErrorFrame(cause))
    } catch {
      /* Closed output. */
    }
  }
  const close = () => {
    if (state === 'closed') return
    state = 'closed'
    queue.close()
    try {
      worker?.close()
    } catch {
      /* Continue closing the worker. */
    }
    outstanding.clear()
    for (const record of records.values())
      record.reject(new Error('Claude worker closed.'))
    records.clear()
    input.stdin.pause()
    try {
      send({ kind: 'exit' })
    } catch {
      /* Closed output. */
    }
  }
  const receive = (line: Buffer) => {
    try {
      const data: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(line)
      )
      const frame = command.parse(data)
      if (frame.kind === 'start') {
        if (state !== 'new') throw new Error('already started')
        const options = frame.options ?? {}
        if (
          [
            'env',
            'canUseTool',
            'hooks',
            'mcpServers',
            'onElicitation',
            'spawnClaudeCodeProcess',
            'abortController'
          ].some(key => Object.hasOwn(options, key))
        )
          throw new Error('nonserializable option')
        state = 'running'
        streaming = frame.prompt === undefined
        worker = startClaudeSdkWorker({
          sdk: input.sdk,
          spawn: createClaudeWorkerSpawn({
            environment: processEnvironmentCopy(),
            report: send,
            record: info =>
              new Promise<void>((resolve, reject) => {
                const id = randomUUID()
                records.set(id, { resolve, reject })
                try {
                  send({ kind: 'process-start', id, ...info })
                } catch (cause) {
                  records.delete(id)
                  reject(cause)
                }
              })
          }),
          prompt: frame.prompt ?? messageIterable(queue),
          options: {
            ...options,
            ...(input.executable === undefined
              ? {}
              : { pathToClaudeCodeExecutable: input.executable }),
            env: process.env
          } as Omit<Options, 'canUseTool' | 'hooks' | 'mcpServers'>,
          ...(frame.mcpServers === undefined
            ? {}
            : {
                mcpServers: Object.fromEntries(
                  Object.entries(frame.mcpServers).map(([name, server]) => [
                    name,
                    {
                      command: server.command,
                      ...(server.args === undefined
                        ? {}
                        : { args: server.args }),
                      ...(server.type === undefined
                        ? {}
                        : { type: server.type }),
                      ...(input.mcpEnvironment?.[name] === undefined
                        ? {}
                        : { env: input.mcpEnvironment[name] })
                    }
                  ])
                )
              }),
          hooks: (frame.hooks ?? {}) as Partial<
            Record<
              HookEvent,
              { matcher?: string; timeout?: number; hookCount?: number }[]
            >
          >,
          ...(frame.host === undefined
            ? {}
            : {
                host: {
                  name: frame.host.name,
                  tools: frame.host.tools,
                  ...(frame.host.timeout === undefined
                    ? {}
                    : { timeout: frame.host.timeout })
                }
              }),
          send: (frame: ClaudeWorkerCallbackFrame) => {
            if (frame.kind === 'callback') {
              outstanding.set(frame.id, frame.name)
              send(frame)
            } else {
              if (frame.kind === 'callback-cancelled') {
                const name = outstanding.get(frame.id)
                outstanding.delete(frame.id)
                completed.set(frame.id, 'cancelled')
                send({ ...frame, name })
                send({
                  kind: 'callback-disposition',
                  id: frame.id,
                  name,
                  status: 'cancelled'
                })
                return
              }
              send(frame)
            }
          }
        })
        // `reads`: the read-only calls this worker takes beyond its first set.
        send({
          kind: 'started',
          reads: [
            'supportedCommands',
            'mcpReadResource',
            'mcpCall',
            'stopTask',
            'getTaskOutput'
          ]
        })
        const current = worker
        const lookups = createMcpToolLookups({
          status: () => current.query.mcpServerStatus(),
          ...(frame.host === undefined ? {} : { hostServer: frame.host.name })
        })
        void (async () => {
          try {
            for await (const message of current.query) {
              if (state !== 'running') break
              for (const frame of await lookups.before(message)) send(frame)
              if (state !== 'running') break
              send({ kind: 'message', message })
              lookups.seen(message)
            }
          } catch (cause) {
            if (state === 'running') error(cause)
          } finally {
            close()
          }
        })()
      } else if (frame.kind === 'process-recorded') {
        const record = records.get(frame.id)
        if (record === undefined) throw new Error('unknown process record')
        records.delete(frame.id)
        if (frame.accepted) record.resolve()
        else record.reject(new Error('Claude process record refused.'))
      } else if (frame.kind === 'close') close()
      else if (frame.kind === 'input') {
        if (
          state !== 'running' ||
          !streaming ||
          !queue.push(frame.message as unknown as SDKUserMessage)
        )
          throw new Error('input unavailable')
      } else if (frame.kind === 'end-input') {
        if (state !== 'running' || !streaming)
          throw new Error('input unavailable')
        queue.close()
      } else if (frame.kind === 'set-host-tools') {
        const current = worker
        toolChanges = toolChanges.then(async () => {
          try {
            if (state !== 'running' || current === null)
              throw new Error('Host tools are unavailable.')
            await current.setHostTools(frame.tools)
            if (state === 'running')
              send({
                kind: 'host-tools-result',
                id: frame.id,
                status: 'applied'
              })
          } catch (cause) {
            if (state !== 'closed')
              send({
                ...claudeErrorFrame(cause),
                kind: 'host-tools-result',
                id: frame.id,
                status: 'failed'
              })
          }
        })
      } else if (frame.kind === 'fork') {
        if (
          state !== 'running' ||
          input.sdk.forkSession === undefined ||
          controls.has(frame.id)
        )
          throw new Error('fork unavailable')
        controls.add(frame.id)
        const forkSession = input.sdk.forkSession
        void (async () => {
          try {
            const result = await forkSession(frame.sessionId, {
              dir: frame.dir,
              ...(frame.upToMessageId === undefined
                ? {}
                : { upToMessageId: frame.upToMessageId })
            })
            if (state === 'running')
              send({
                kind: 'fork-result',
                id: frame.id,
                sessionId: result.sessionId
              })
          } catch (cause) {
            if (state === 'running')
              send({
                ...claudeErrorFrame(cause),
                kind: 'fork-error',
                id: frame.id
              })
          }
        })()
      } else if (frame.kind === 'control') {
        if (state !== 'running' || worker === null || controls.has(frame.id))
          throw new Error('control unavailable')
        controls.add(frame.id)
        const current = worker
        const runControl = async () => {
          try {
            let result: unknown
            switch (frame.method) {
              case 'initializationResult':
                result = await current.query.initializationResult()
                break
              case 'supportedCommands':
                result = await current.query.supportedCommands()
                break
              case 'interrupt':
                result = await current.query.interrupt()
                break
              case 'setModel':
                result = await current.query.setModel(
                  frame.value === undefined
                    ? undefined
                    : z.string().parse(frame.value)
                )
                break
              case 'setPermissionMode':
                result = await current.query.setPermissionMode(
                  frame.value as PermissionMode
                )
                break
              case 'applyFlagSettings':
                result = await current.query.applyFlagSettings(
                  frame.value as Parameters<
                    typeof current.query.applyFlagSettings
                  >[0]
                )
                break
              case 'setMcpServers':
                result = await current.setMcpServers(
                  frame.value as Parameters<typeof current.setMcpServers>[0]
                )
                break
              case 'mcpReadResource': {
                const read = mcpReadValue.parse(frame.value)
                result = await current.query.readMcpResource(
                  read.server,
                  read.uri
                )
                break
              }
              case 'mcpCall':
                result = await controlRequest(current.query, {
                  ...mcpCallValue.parse(frame.value),
                  subtype: 'mcp_call',
                  result_not_for_model: true,
                  check_permissions: true
                })
                break
              case 'stopTask':
                result = await current.query.stopTask(
                  z.string().parse(frame.value)
                )
                break
              // The SDK's query has this call; its types don't declare it.
              case 'getTaskOutput':
                result = await (
                  current.query as unknown as {
                    getTaskOutput(taskId: string): Promise<unknown>
                  }
                ).getTaskOutput(z.string().parse(frame.value))
                break
            }
            if (state === 'running')
              send({
                kind: 'control-result',
                id: frame.id,
                result: result ?? null
              })
          } catch (cause) {
            if (state === 'running')
              send({
                ...claudeErrorFrame(cause),
                kind: 'control-error',
                id: frame.id
              })
          }
        }
        if (
          frame.method === 'setModel' ||
          frame.method === 'setPermissionMode' ||
          frame.method === 'applyFlagSettings'
        )
          selectionControls = selectionControls.then(runControl)
        else void runControl()
      } else {
        const name = outstanding.get(frame.id)
        const status =
          completed.get(frame.id) === 'cancelled'
            ? 'late'
            : name !== frame.name || state !== 'running' || worker === null
              ? 'rejected'
              : worker.answer(frame)
                ? 'accepted'
                : 'rejected'
        if (status === 'accepted') {
          outstanding.delete(frame.id)
          completed.set(frame.id, 'accepted')
        }
        send({
          kind: 'callback-disposition',
          id: frame.id,
          name: frame.name,
          status
        })
      }
    } catch (cause) {
      error(cause)
      if (
        cause instanceof RangeError ||
        (state === 'running' && worker === null)
      )
        close()
    }
  }
  input.stdin.on('data', (chunk: Buffer) => {
    if (state === 'closed') return
    try {
      buffered = Buffer.concat([buffered, chunk])
      while (true) {
        const end = buffered.indexOf(10)
        if (end < 0) break
        const line = buffered.subarray(0, end)
        buffered = buffered.subarray(end + 1)
        receive(line)
      }
    } catch (cause) {
      error(cause)
      close()
    }
  })
  input.stdin.once('end', close)
  input.stdin.once('error', cause => {
    error(cause)
    close()
  })
  return { close }
}
