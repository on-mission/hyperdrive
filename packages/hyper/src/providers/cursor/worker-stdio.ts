import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import { cursorSdkModelSelection } from './model-selection.js'
import type { CursorSdkModule } from './sdk-install.js'
import { startCursorSdkWorker } from './sdk-worker.js'
import type { CursorWorkerCallbackFrame } from './worker-callbacks.js'
import { takeCursorMcpEnvironment } from './worker-environment.js'
import { cursorWorkerError } from './worker-errors.js'

const host = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      inputSchema: z.record(z.string(), z.json())
    })
  ),
  /**
   * The 'harness' tools Hyper's own MCP server serves, as one key. A change
   * opens the agent again, so the SDK lists the server's tools again.
   */
  harness: z.string().optional()
})
/** Hyper's MCP server for 'harness' host tools, as the SDK starts it. */
const hostServer = z.object({
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string())
})
const sdkModel = z.object({
  id: z.string(),
  params: z
    .array(
      z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })
    )
    .optional(),
  maxMode: z.boolean().optional()
})
const command = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('open'),
    sessionKey: z.string(),
    cwd: z.string(),
    modelId: z.string(),
    harnessOptions: z.record(z.string(), z.json()).optional(),
    model: sdkModel.optional(),
    effort: z.union([z.string(), z.boolean()]).optional(),
    mcpServers: z.record(z.string(), z.json()).optional(),
    vendorSessionId: z.string().optional(),
    host: host.optional(),
    hostServer: hostServer.optional(),
    permission: z.enum(['full', 'accept-edits']).optional()
  }),
  z.object({
    kind: z.literal('prompt'),
    images: z
      .array(z.object({ data: z.string(), mimeType: z.string() }))
      .optional(),
    commandId: z.string().optional(),
    sessionKey: z.string(),
    text: z.string(),
    modelId: z.string(),
    model: sdkModel.optional(),
    effort: z.union([z.string(), z.boolean()]).optional(),
    usedAppendedContext: z.boolean().optional(),
    host: host.optional()
  }),
  /** Call the SDK's `summarize()` now. The SDK decides whether it can. */
  z.object({
    kind: z.literal('summarize'),
    commandId: z.string(),
    sessionKey: z.string()
  }),
  z.object({
    kind: z.literal('continue'),
    commandId: z.string(),
    sessionKey: z.string(),
    /** The turn being carried on, for the record. */
    turnId: z.string(),
    modelId: z.string(),
    model: sdkModel.optional(),
    effort: z.union([z.string(), z.boolean()]).optional(),
    host: host.optional()
  }),
  z.object({
    kind: z.literal('steer'),
    commandId: z.string(),
    sessionKey: z.string(),
    text: z.string()
  }),
  z.object({ kind: z.literal('interrupt'), sessionKey: z.string().optional() }),
  z.object({
    kind: z.literal('tool-result'),
    id: z.string(),
    text: z.string(),
    failed: z.boolean(),
    images: z
      .array(z.object({ data: z.string(), mediaType: z.string() }))
      .optional()
  }),
  z.object({
    kind: z.literal('callback-result'),
    id: z.string(),
    name: z.string(),
    result: z.unknown()
  }),
  z.object({ kind: z.literal('callback-error'), id: z.string() }),
  z.object({ kind: z.literal('end-work') }),
  z.object({ kind: z.literal('close') })
])

export const serveCursorWorker = (input: {
  stdin: Readable
  stdout: Writable
  sdk: CursorSdkModule
  mcpEnvironment?: Readonly<Record<string, Record<string, string>>>
  toolApproval?: boolean
}) => {
  const toolApproval = input.toolApproval === true
  let state: 'new' | 'running' | 'closed' = 'new'
  let turn = Promise.resolve()
  const send = (value: unknown) => {
    const encoded = Buffer.from(`${JSON.stringify(value)}\n`)
    input.stdout.write(encoded)
  }
  const error = (cause: unknown) => {
    try {
      send({
        kind: 'error',
        message: cause instanceof Error ? cause.message : String(cause),
        error: cursorWorkerError(input.sdk, cause)
      })
    } catch {
      /* closed */
    }
  }
  const applyMcpEnv = (servers: Record<string, unknown> | undefined) => {
    if (servers === undefined || input.mcpEnvironment === undefined)
      return servers
    return Object.fromEntries(
      Object.entries(servers).map(([name, config]) => {
        const value =
          config !== null &&
          typeof config === 'object' &&
          !Array.isArray(config)
            ? (config as Record<string, unknown>)
            : {}
        const extra = input.mcpEnvironment?.[name]
        return [
          name,
          {
            ...value,
            ...(extra === undefined
              ? {}
              : { env: { ...(value['env'] as object), ...extra } })
          }
        ]
      })
    )
  }
  const worker = startCursorSdkWorker({
    sdk: input.sdk,
    toolApproval,
    send: frame => {
      if (frame && typeof frame === 'object' && 'kind' in frame) {
        const kind = (frame as { kind: string }).kind
        if (kind === 'callback') {
          send(frame)
          return
        }
        if (kind === 'callback-cancelled') {
          const cancelled = frame as { kind: 'callback-cancelled'; id: string }
          send({
            kind: 'callback-disposition',
            id: cancelled.id,
            status: 'cancelled'
          })
          return
        }
      }
      send(frame)
    }
  })
  state = 'running'
  const close = async () => {
    if (state === 'closed') return
    state = 'closed'
    await worker.close()
  }
  let buffered = Buffer.alloc(0)
  const processLines = (lines: string[]) => {
    for (const line of lines) {
      if (line.length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        error('invalid json')
        continue
      }
      const frame = command.safeParse(parsed)
      if (!frame.success) {
        const detail = frame.error.issues
          .map(issue => {
            const path =
              issue.path.length > 0
                ? `${String(issue.path[0])}${issue.path
                    .slice(1)
                    .map(part => `.${String(part)}`)
                    .join('')}`
                : 'command'
            return `${path}: ${issue.message}`
          })
          .join('; ')
        error(
          detail.length > 0
            ? `invalid command: ${detail}`
            : 'invalid command: payload failed validation.'
        )
        continue
      }
      const value = frame.data
      if (value.kind === 'close') {
        void close()
        continue
      }
      if (value.kind === 'end-work') {
        // Hyper stops this worker once it reads the answer.
        void worker
          .endWork()
          .catch(error)
          .finally(() => send({ kind: 'work-ended' }))
        continue
      }
      if (value.kind === 'open') {
        void worker
          .open({
            sessionKey: value.sessionKey,
            cwd: value.cwd,
            modelId: value.modelId,
            ...(value.harnessOptions === undefined
              ? {}
              : { harnessOptions: value.harnessOptions }),
            ...(value.model === undefined
              ? {}
              : { model: cursorSdkModelSelection(value.model) }),
            ...(value.effort === undefined ? {} : { effort: value.effort }),
            ...(applyMcpEnv(value.mcpServers) === undefined
              ? {}
              : {
                  mcpServers: applyMcpEnv(value.mcpServers) as Record<
                    string,
                    unknown
                  >
                }),
            ...(value.vendorSessionId === undefined
              ? {}
              : { vendorSessionId: value.vendorSessionId }),
            ...(value.permission === undefined
              ? {}
              : { permission: value.permission }),
            ...(value.hostServer === undefined
              ? {}
              : { hostServer: value.hostServer }),
            ...(value.host?.harness === undefined
              ? {}
              : { harness: value.host.harness })
          })
          .catch(error)
        continue
      }
      if (value.kind === 'tool-result' || value.kind === 'callback-result') {
        if (value.kind === 'tool-result')
          worker.toolResult(value.id, value.text, value.failed, value.images)
        else {
          const accepted = worker.answerCallback(value)
          if (accepted) {
            send({
              kind: 'callback-disposition',
              id: value.id,
              status: 'accepted'
            })
          } else {
            send({
              kind: 'callback-disposition',
              id: value.id,
              status: 'rejected'
            })
          }
        }
        continue
      }
      if (value.kind === 'callback-error') {
        worker.answerCallback(value)
        send({
          kind: 'callback-disposition',
          id: value.id,
          status: 'rejected'
        })
        continue
      }
      if (value.kind === 'prompt') {
        worker.beginPrompt(value.sessionKey)
        turn = turn
          .catch(() => {})
          .then(() =>
            worker!.sendTurn({
              sessionKey: value.sessionKey,
              ...(value.commandId === undefined
                ? {}
                : { commandId: value.commandId }),
              text: value.text,
              ...(value.images === undefined ? {} : { images: value.images }),
              modelId: value.modelId,
              ...(value.model === undefined
                ? {}
                : { model: cursorSdkModelSelection(value.model) }),
              ...(value.effort === undefined ? {} : { effort: value.effort }),
              hostTools: value.host?.tools ?? [],
              ...(value.host?.harness === undefined
                ? {}
                : { harness: value.host.harness })
            })
          )
        continue
      }
      if (value.kind === 'summarize') {
        void worker
          .summarize({
            sessionKey: value.sessionKey,
            commandId: value.commandId
          })
          .catch(error)
        continue
      }
      if (value.kind === 'continue') {
        worker.beginPrompt(value.sessionKey)
        turn = turn
          .catch(() => {})
          .then(() =>
            worker!.sendTurn({
              sessionKey: value.sessionKey,
              commandId: value.commandId,
              resume: true,
              text: '',
              modelId: value.modelId,
              ...(value.model === undefined
                ? {}
                : { model: cursorSdkModelSelection(value.model) }),
              ...(value.effort === undefined ? {} : { effort: value.effort }),
              hostTools: value.host?.tools ?? [],
              ...(value.host?.harness === undefined
                ? {}
                : { harness: value.host.harness })
            })
          )
        continue
      }
      if (value.kind === 'steer') {
        void worker
          .steer(value.sessionKey, value.text, value.commandId)
          .catch(error)
        continue
      }
      if (value.kind === 'interrupt') {
        void worker.cancel(value.sessionKey).catch(error)
      }
    }
  }
  input.stdin.on('data', chunk => {
    if (state === 'closed') return
    try {
      buffered = Buffer.concat([buffered, chunk])
      let newline = buffered.indexOf(10)
      while (newline !== -1) {
        const line = buffered.subarray(0, newline).toString('utf8')
        buffered = buffered.subarray(newline + 1)
        processLines([line])
        newline = buffered.indexOf(10)
      }
    } catch (cause) {
      error(cause)
      void close()
    }
  })
  input.stdin.on('end', () => {
    try {
      if (state !== 'closed' && buffered.length > 0)
        processLines([buffered.toString('utf8')])
    } catch (cause) {
      error(cause)
    } finally {
      void close()
    }
  })
}
