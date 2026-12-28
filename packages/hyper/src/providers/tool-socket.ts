import { createHash } from 'node:crypto'
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS
} from '@modelcontextprotocol/sdk/types.js'
import type { DeclaredToolSet, JsonValue } from '../events/values.js'
import { decodeJsonLines } from '../keeper/json-lines.js'
import type { LaunchSpec } from '../keeper/port.js'
import {
  type ConnectionId,
  type MessageAnchor,
  opId,
  type RecordEntry,
  type RequestId,
  requestId,
  sourceKey
} from '../keeper/record.js'
import { localListenAddress, localSocketsHalfClose } from '../platform/host.js'
import type {
  Command,
  Encoded,
  FoldContext,
  FoldOutput,
  HostToolResult,
  RequestOrigin,
  StartInput
} from './contract.js'

import { hostToolContent, hostToolImages } from './mcp-result.js'
import { toolIdFor } from './tool-id.js'

/** The images of a reply this socket wrote, read back from its content. */
const writtenImages = (
  content: readonly { type?: unknown; data?: unknown; mimeType?: unknown }[]
): Pick<HostToolResult, 'images'> => {
  const images = hostToolImages(
    content.flatMap(block =>
      block.type === 'image'
        ? [{ data: block.data, mediaType: block.mimeType }]
        : []
    )
  )
  return images.length === 0 ? {} : { images }
}

const channel = 'hyper-tools'
const serverName = (tools: DeclaredToolSet) => tools.name ?? 'hyper_host_tools'
const qualify = (server: string, tool: string) => `${server}__${tool}`
/** The relay where a socket can be half-closed: stdin ending ends the socket. */
export const relayWithHalfClose = `
const socket = require('node:net').connect(process.argv[1]);
process.stdin.pipe(socket);
socket.pipe(process.stdout, { end: false });
process.stdin.once('end', () => socket.end(() => socket.destroy()));
socket.once('close', () => process.stdin.destroy());
socket.once('error', error => {
  console.error(error.message);
  process.exitCode = 1;
});
process.stdout.once('error', () => socket.destroy());
`

/**
 * The relay where closing a pipe's write side closes the whole pipe (Windows),
 * so stdin ending must not end the pipe: a reply may still be due. A relay
 * whose stdin ends lives on until the harness's own shutdown kills it, or
 * until Keeper or the job ends; that is the harness's normal fallback.
 */
export const relayWithoutHalfClose = `
const socket = require('node:net').connect(process.argv[1]);
process.stdin.pipe(socket, { end: false });
socket.pipe(process.stdout, { end: false });
socket.once('close', () => process.stdin.destroy());
socket.once('error', error => {
  console.error(error.message);
  process.exitCode = 1;
});
process.stdout.once('error', () => socket.destroy());
`

type SocketInput = Pick<
  StartInput<JsonValue>,
  'incarnation' | 'tools' | 'socketRoot' | 'nodeBinary'
>
const pathFor = ({ incarnation, socketRoot }: SocketInput) => {
  if (socketRoot === undefined)
    throw new Error('Host tools require the keeper socket directory.')
  const suffix = createHash('sha256')
    .update(incarnation)
    .digest('hex')
    .slice(0, 24)
  return localListenAddress(socketRoot, `tools-${suffix}`)
}

type Anchor = { [K in keyof MessageAnchor]: MessageAnchor[K] }
type Origin = { [K in keyof RequestOrigin]: RequestOrigin[K] }
type Call = {
  request: RequestId
  id: string | number
  connection: ConnectionId
  origin: Origin
  anchor: Anchor
  reply?: { seq: number; result: HostToolResult }
}

/** JSON state to keep in a provider's settled-turn body for same-process replay. */
export type ToolSocketState = {
  decoders: Record<string, { bytes: number[]; anchor: Anchor | null }>
  calls: Record<string, Call>
  /** Optional for bodies saved before live list changes were supported. */
  listChanged?: boolean
  selected?: {
    name?: string
    hash: string
    tools: {
      id?: string
      name: string
      description: string
      schemaVersion: number
      inputSchema: JsonValue
    }[]
  }
  pending?: NonNullable<ToolSocketState['selected']>['tools']
  initialized?: Record<string, true>
}

export type ToolSocketChange = {
  id: string
  tools: DeclaredToolSet
  previous: DeclaredToolSet
  waiting: Record<string, string>
}

const frame = (value: JsonValue) => Buffer.from(`${JSON.stringify(value)}\n`)
const reply = (id: string | number, result: JsonValue) =>
  frame({ jsonrpc: '2.0', id, result })
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const requestKey = (connection: string, id: string | number) =>
  JSON.stringify([connection, id])
const socketConnection = (connection: string) =>
  connection.startsWith(`${channel}#`)
const callForWrite = (state: ToolSocketState, id: string) =>
  Object.values(state.calls).find(
    call => opId.command(call.anchor.incarnation, call.request, 0) === id
  )

const close = (
  state: ToolSocketState,
  call: Call,
  how: 'answered' | 'cancelled' | 'turn-ended',
  result?: HostToolResult
): readonly FoldOutput<never>[] => {
  delete state.calls[requestKey(call.connection, call.id)]
  return [
    {
      type: 'event',
      key: sourceKey({ anchor: call.anchor, kind: 'tool.completed' }),
      event: {
        type: 'tool.completed',
        toolCallId: call.request,
        ...(call.origin.turnId === null ? {} : { turnId: call.origin.turnId }),
        ...(call.origin.helperId === null
          ? {}
          : { helperId: call.origin.helperId }),
        status:
          result === undefined
            ? 'stopped'
            : result.failed
              ? 'failed'
              : 'completed',
        output: result?.text ?? '',
        ...(result?.images === undefined || result.images.length === 0
          ? {}
          : { images: result.images.map(image => ({ ...image })) })
      }
    },
    how === 'answered'
      ? { type: 'reply-disposition', request: call.request, status: 'accepted' }
      : { type: 'request-closed', request: call.request, how }
  ]
}

/** The command a vendor starts to reach the socket, and the variable that carries its path. */
export type SocketRelay = {
  command: string
  args: readonly string[]
  socketVariable: string
}

/** Carry a provider's declared consumer tools over an MCP stdio server. */
export const ToolSocket = {
  /** Ask the keeper to own the listener for this agent process. */
  launch(
    launch: LaunchSpec,
    input: SocketInput,
    options?: { includeEmpty?: boolean }
  ): LaunchSpec {
    if (input.tools.tools.length === 0 && !options?.includeEmpty) return launch
    return {
      ...launch,
      channels: [
        ...launch.channels,
        { type: 'unix-listen', id: channel, path: pathFor(input) }
      ]
    }
  },

  /**
   * Include this entry alongside the consumer's MCP servers in startup and resume.
   * A provider whose vendor allows only its own command passes `route`: the
   * command and arguments the vendor starts, and the variable that carries the
   * socket path.
   */
  server(
    input: SocketInput,
    name = serverName(input.tools),
    route?: SocketRelay,
    options?: { includeEmpty?: boolean }
  ) {
    if (input.tools.tools.length === 0 && !options?.includeEmpty) return []
    if (route !== undefined)
      return [
        {
          name,
          command: route.command,
          args: [...route.args],
          env: [{ name: route.socketVariable, value: pathFor(input) }]
        }
      ]
    return [
      {
        name,
        command: input.nodeBinary,
        args: [
          '-e',
          localSocketsHalfClose() ? relayWithHalfClose : relayWithoutHalfClose,
          pathFor(input)
        ],
        env: []
      }
    ]
  },

  withHostTools(body: JsonValue, tools: DeclaredToolSet): JsonValue {
    if (body === null || typeof body !== 'object' || Array.isArray(body))
      return body
    const socket = body['socket']
    if (socket === null || typeof socket !== 'object' || Array.isArray(socket))
      return body
    return {
      ...body,
      socket: {
        ...socket,
        selected: { ...tools, tools: tools.tools.map(tool => ({ ...tool })) }
      }
    }
  },

  /** Install a recorded list and wait for each notification's write receipt. */
  beginChange(
    state: ToolSocketState,
    previous: DeclaredToolSet,
    tools: DeclaredToolSet,
    id: string,
    context: FoldContext
  ) {
    const sends = ToolSocket.install(state, tools, id)
    const waiting = Object.fromEntries(
      sends
        .filter(item => item.type === 'send')
        .map(item => [
          opId.send(context.incarnation, item.actionId),
          item.connection
        ])
    )
    const change =
      Object.keys(waiting).length === 0
        ? null
        : { id, tools, previous, waiting }
    const out: readonly FoldOutput<never>[] =
      change === null
        ? [
            ...sends,
            {
              type: 'host-tools-result',
              commandId: id,
              tools,
              result: { kind: 'applied' }
            }
          ]
        : sends
    return { change, out }
  },

  /** Complete or roll back a change when its notifications receive outcomes. */
  settleChange(
    state: ToolSocketState,
    change: ToolSocketChange | null,
    entry: RecordEntry,
    provider: string
  ) {
    if (change === null)
      return { change, out: [] as readonly FoldOutput<never>[] }
    const closed =
      (entry.kind === 'connection-closed' ||
        entry.kind === 'connection-broken') &&
      Object.values(change.waiting).includes(entry.connection)
    const outcome =
      entry.kind === 'write-outcome' && change.waiting[entry.opId] !== undefined
        ? entry.outcome
        : undefined
    if (outcome === 'written' && entry.kind === 'write-outcome')
      delete change.waiting[entry.opId]
    if (closed || outcome === 'partial') {
      state.selected = {
        ...change.previous,
        tools: change.previous.tools.map(tool => ({ ...tool }))
      }
      return {
        change: null,
        tools: change.previous,
        out: [
          {
            type: 'host-tools-result',
            commandId: change.id,
            tools: change.tools,
            result: {
              kind: 'failed',
              failure: {
                code: closed
                  ? 'host-tools-connection-closed'
                  : 'host-tools-notification-partial',
                message: closed
                  ? `The ${provider} tool connection closed during the change.`
                  : `${provider} did not receive the complete tool notification.`
              }
            }
          }
        ] as readonly FoldOutput<never>[]
      }
    }
    if (outcome === 'written' && Object.keys(change.waiting).length === 0)
      return {
        change: null,
        out: [
          {
            type: 'host-tools-result',
            commandId: change.id,
            tools: change.tools,
            result: { kind: 'applied' }
          }
        ] as readonly FoldOutput<never>[]
      }
    return { change, out: [] as readonly FoldOutput<never>[] }
  },

  /** Suppress a harness display event for a call already shown by this socket. */
  ownsTool(
    tools: DeclaredToolSet,
    nativeName: string,
    qualifyName = qualify
  ): boolean {
    return tools.tools.some(
      tool => qualifyName(serverName(tools), tool.name) === nativeName
    )
  },

  /** Start empty for a new agent. On continue use the state saved in the turn body. */
  initial(options?: { listChanged?: boolean }): ToolSocketState {
    return {
      decoders: {},
      calls: {},
      ...(options?.listChanged ? { listChanged: true, initialized: {} } : {})
    }
  },

  /** Apply a recorded complete set before returning notification actions.
   * The caller must invoke this only while folding the ordered change record.
   * A repeat with the same change id produces identical action IDs. */
  install(
    state: ToolSocketState,
    tools: DeclaredToolSet,
    changeId: string
  ): readonly FoldOutput<never>[] {
    if (state.listChanged !== true)
      throw new Error('This socket did not negotiate live tool changes.')
    state.selected = {
      ...(tools.name === undefined ? {} : { name: tools.name }),
      hash: tools.hash,
      tools: tools.tools.map(tool => ({
        ...tool,
        inputSchema: structuredClone(tool.inputSchema)
      }))
    }
    return Object.keys(state.initialized ?? {})
      .sort()
      .map(connection => ({
        type: 'send' as const,
        connection: connection as ConnectionId,
        bytes: frame({
          jsonrpc: '2.0',
          method: 'notifications/tools/list_changed'
        }),
        actionId: `tool-list-changed/${createHash('sha256')
          .update(JSON.stringify([changeId, connection]))
          .digest('hex')}`
      }))
  },

  /** Fold the MCP traffic and its write receipts. Pass the caller and turn known to the provider. */
  apply(
    state: ToolSocketState,
    tools: DeclaredToolSet,
    origin: RequestOrigin,
    entry: RecordEntry,
    context: FoldContext
  ): readonly FoldOutput<never>[] {
    if (entry.kind === 'write-outcome') {
      const call = callForWrite(state, entry.opId)
      if (call?.reply === undefined || call.reply.seq !== entry.attemptSeq)
        return []
      if (entry.outcome === 'written')
        return close(state, call, 'answered', call.reply.result)
      if (entry.outcome === 'partial') return close(state, call, 'cancelled')
      delete call.reply
      return []
    }
    if (!('connection' in entry) || !socketConnection(entry.connection))
      return []
    if (
      entry.kind === 'connection-closed' ||
      entry.kind === 'connection-broken'
    ) {
      const decoder = state.decoders[entry.connection]
      const last =
        decoder === undefined
          ? []
          : decodeJsonLines(decoder, entry, context, 'in', entry.connection)
      delete state.decoders[entry.connection]
      if (state.initialized !== undefined)
        delete state.initialized[entry.connection]
      return [
        ...last.map(({ anchor, value }) => ({
          type: 'raw' as const,
          key: sourceKey({ anchor, kind: 'raw' }),
          frame: value as JsonValue
        })),
        ...Object.values(state.calls).flatMap(call =>
          call.connection === entry.connection
            ? close(state, call, 'cancelled')
            : []
        )
      ]
    }
    if (entry.kind !== 'bytes') return []
    if (entry.dir === 'out') {
      const call =
        entry.opId === null ? undefined : callForWrite(state, entry.opId)
      if (call !== undefined) {
        const { result } = JSON.parse(Buffer.from(entry.bytes).toString('utf8'))
        call.reply = {
          seq: entry.stamp.seq,
          result: {
            text: result.content[0].text,
            failed: result.isError,
            ...writtenImages(result.content)
          }
        }
      }
      return []
    }

    tools = state.selected ?? tools
    const connection = entry.connection as ConnectionId
    state.decoders[connection] ??= { bytes: [], anchor: null }
    const decoder = state.decoders[connection]
    const out: FoldOutput<never>[] = []
    for (const { value, anchor } of decodeJsonLines(
      decoder,
      entry,
      context,
      'in',
      connection
    )) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        out.push({
          type: 'raw',
          key: sourceKey({ anchor, kind: 'raw' }),
          frame: value as JsonValue
        })
        continue
      }
      const { id, method, params: rawParams } = object(value)
      const params = object(rawParams)
      if (method === 'notifications/cancelled') {
        const cancelled = params['requestId']
        if (typeof cancelled === 'string' || typeof cancelled === 'number') {
          const call = state.calls[requestKey(connection, cancelled)]
          if (call !== undefined) out.push(...close(state, call, 'cancelled'))
        }
      }
      if (typeof id !== 'string' && typeof id !== 'number') continue
      const send = (bytes: Uint8Array) =>
        out.push({
          type: 'send',
          connection,
          bytes,
          actionId: sourceKey({ anchor, kind: 'tool-socket-reply' })
        })
      if (method === 'initialize') {
        if (state.listChanged === true) {
          state.initialized ??= {}
          state.initialized[connection] = true
        }
        const version = params['protocolVersion']
        send(
          reply(id, {
            protocolVersion:
              typeof version === 'string' &&
              SUPPORTED_PROTOCOL_VERSIONS.includes(version)
                ? version
                : LATEST_PROTOCOL_VERSION,
            capabilities: {
              tools: state.listChanged === true ? { listChanged: true } : {}
            },
            serverInfo: { name: serverName(tools), version: '1.0.0' }
          })
        )
      } else if (method === 'ping') send(reply(id, {}))
      else if (method === 'tools/list')
        send(
          reply(id, {
            tools: tools.tools.map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema
            }))
          })
        )
      else if (method === 'tools/call' && typeof params['name'] === 'string') {
        const name = params['name']
        const declared =
          tools.tools.find(tool => tool.name === name) ??
          state.pending?.find(tool => tool.name === name)
        if (declared === undefined) {
          send(
            frame({
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: ${name}` }
            })
          )
          continue
        }
        const key = requestKey(connection, id)
        if (state.calls[key] !== undefined) continue
        const request = requestId({
          incarnation: context.incarnation,
          connection,
          vendorRequestId: id,
          firstSeen: anchor
        })
        state.calls[key] = { request, id, connection, origin, anchor }
        const input = (params['arguments'] ?? {}) as JsonValue
        out.push(
          {
            type: 'event',
            key: sourceKey({ anchor, kind: 'tool.started' }),
            event: {
              type: 'tool.started',
              kind: 'host',
              toolCallId: request,
              name,
              nativeName: qualify(serverName(tools), name),
              input: JSON.stringify(input),
              ...(origin.turnId === null ? {} : { turnId: origin.turnId }),
              ...(origin.helperId === null ? {} : { helperId: origin.helperId })
            }
          },
          {
            type: 'request-opened',
            request,
            what: {
              kind: 'tool-call',
              origin,
              callId: request,
              tool: name,
              toolId: toolIdFor([declared], name)!,
              input,
              schemaVersion: declared.schemaVersion
            }
          }
        )
      } else
        send(
          frame({
            jsonrpc: '2.0',
            id,
            error:
              method === 'tools/call'
                ? { code: -32602, message: 'A tool name is required.' }
                : { code: -32601, message: 'Method not found.' }
          })
        )
    }
    return out
  },

  /** Route a tool result to the exact connection and typed request ID that asked for it. */
  encode(
    state: ToolSocketState,
    command: Command
  ): readonly Encoded[] | undefined {
    if (command.type !== 'tool-result') return undefined
    const call = Object.values(state.calls).find(
      call => call.request === command.request
    )
    if (call === undefined) return undefined
    return [
      {
        connection: call.connection,
        bytes: reply(call.id, {
          content: hostToolContent(command.result),
          isError: command.result.failed
        })
      }
    ]
  },

  /** Close outstanding calls owned by an ended turn before saving its body. */
  endTurn(
    state: ToolSocketState,
    turnId: string
  ): readonly FoldOutput<never>[] {
    return Object.values(state.calls).flatMap(call =>
      (call.origin.owningTurnId ?? call.origin.turnId) !== turnId
        ? []
        : // Keeper records a write's outcome after the write, so the agent
          // can act on a recorded answer and end its turn first.
          call.reply === undefined
          ? close(state, call, 'turn-ended')
          : close(state, call, 'answered', call.reply.result)
    )
  }
}
