import { randomUUID } from 'node:crypto'
import type {
  HookEvent,
  Options,
  SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { ClaudeSdkModule } from './sdk-install.js'
import {
  type ClaudeWorkerCallbackFrame,
  createClaudeWorkerCallbacks
} from './worker-callbacks.js'

const list = z.object({ method: z.literal('tools/list') })
const call = z.object({
  method: z.literal('tools/call'),
  params: z.object({
    name: z.string(),
    arguments: z.unknown().optional(),
    _meta: z.unknown().optional()
  })
})

type HostTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}
type WorkerOptions = Omit<Options, 'canUseTool' | 'hooks' | 'mcpServers'>

/**
 * The SDK-side half of a Claude worker. It retains the native query and MCP
 * server and forwards callback identity and arguments; the adapter decides
 * permissions, hook results and host-tool execution. It owns no event mapping.
 */
export const startClaudeSdkWorker = (input: {
  sdk: Pick<ClaudeSdkModule, 'query' | 'createSdkMcpServer'>
  prompt: string | AsyncIterable<SDKUserMessage>
  options: WorkerOptions
  mcpServers?: Options['mcpServers']
  hooks: Partial<
    Record<
      HookEvent,
      { matcher?: string; timeout?: number; hookCount?: number }[]
    >
  >
  host?: { name: string; timeout?: number; tools: HostTool[] }
  send: (frame: ClaudeWorkerCallbackFrame) => void
  spawn?: NonNullable<Options['spawnClaudeCodeProcess']>
}) => {
  const callbacks = createClaudeWorkerCallbacks(input.send)
  const ask = (name: string, value: unknown, signal: AbortSignal) =>
    callbacks.call(randomUUID(), name, value, signal)
  const hooks: Options['hooks'] = {}
  for (const [event, matchers] of Object.entries(input.hooks)) {
    if (matchers === undefined) continue
    hooks[event as HookEvent] = matchers.map(
      ({ hookCount, ...matcher }, matcherIndex) => ({
        ...matcher,
        hooks: Array.from(
          { length: hookCount ?? 1 },
          (_, hookIndex) =>
            async (value, toolUseID, { signal }) => {
              if (event === 'PostCompact') {
                input.send({ kind: 'post-compact', value })
                return {}
              }
              // Observes only: the prompt Claude is about to run, also one
              // it started by itself. It never blocks, edits or adds context.
              if (event === 'UserPromptSubmit') {
                input.send({ kind: 'prompt-submit', value })
                return {}
              }
              // Observes only: the session's crons and wakeups, which Claude
              // gives nowhere else. It never blocks or continues the turn.
              if (event === 'Stop') {
                input.send({ kind: 'stop-hook', value })
                return {}
              }
              return (await ask(
                'hook',
                { event, matcherIndex, hookIndex, value, toolUseID },
                signal
              )) as Awaited<
                ReturnType<
                  NonNullable<
                    NonNullable<Options['hooks']>[HookEvent]
                  >[number]['hooks'][number]
                >
              >
            }
        )
      })
    )
  }
  let server: ReturnType<ClaudeSdkModule['createSdkMcpServer']> | undefined
  let tools = input.host?.tools ?? []
  if (input.host !== undefined) {
    const host = input.host
    server = input.sdk.createSdkMcpServer({
      name: host.name,
      ...(host.timeout === undefined ? {} : { timeout: host.timeout }),
      tools: []
    })
    const native = server.instance.server
    native.registerCapabilities({ tools: { listChanged: true } })
    native.setRequestHandler(list, () => ({
      tools: tools.map(tool => ({
        ...tool,
        _meta: { 'anthropic/alwaysLoad': true }
      }))
    }))
    native.setRequestHandler(
      call,
      async ({ params }, { signal }) =>
        (await ask('host-tool', params, signal)) as {
          content: (
            | { type: 'text'; text: string }
            | { type: 'image'; data: string; mimeType: string }
          )[]
          isError?: boolean
        }
    )
  }
  const hostedServer =
    server === undefined
      ? undefined
      : { ...server, disableAutoBackground: true }
  const query = input.sdk.query({
    prompt: input.prompt,
    options: {
      ...input.options,
      ...(input.spawn === undefined
        ? {}
        : { spawnClaudeCodeProcess: input.spawn }),
      hooks,
      mcpServers: {
        ...input.mcpServers,
        ...(hostedServer === undefined
          ? {}
          : { [hostedServer.name]: hostedServer })
      },
      onElicitation: async (request, { signal, ...options }) =>
        (await ask('elicitation', { request, options }, signal)) as Awaited<
          ReturnType<NonNullable<Options['onElicitation']>>
        >,
      canUseTool: async (toolName, toolInput, { signal, ...options }) =>
        (await ask(
          'permission',
          { toolName, toolInput, options },
          signal
        )) as Awaited<ReturnType<NonNullable<Options['canUseTool']>>>
    }
  })
  return {
    query,
    async setHostTools(next: HostTool[]) {
      if (server === undefined) throw new Error('Host tools are unavailable.')
      const previous = tools
      tools = next
      try {
        await server.instance.server.sendToolListChanged()
      } catch (cause) {
        tools = previous
        throw cause
      }
    },
    setMcpServers(servers: Parameters<typeof query.setMcpServers>[0]) {
      return query.setMcpServers({
        ...servers,
        ...(hostedServer === undefined
          ? {}
          : { [hostedServer.name]: hostedServer })
      })
    },
    answer: callbacks.answer,
    close() {
      callbacks.close()
      query.close()
    }
  }
}
