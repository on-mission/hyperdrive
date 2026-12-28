import type { JsonValue } from '../../events/json.js'
import type { Command, Encoded, FoldOutput } from '../contract.js'
import { resourceRead, toolCallResult } from '../mcp-result.js'
import { GrokFailure } from './failure.js'
import type { Body } from './state.js'
import { bytes, stdio } from './state.js'

// Grok's own calls (undocumented; seen in Grok 1.0.116), named by the
// fields Grok asks for.
const resourceReadMethod = '_x.ai/mcp/read_resource'
const toolCallMethod = '_x.ai/mcp/call'
const resourcePrefix = 'resource/'
const toolCallPrefix = 'toolcall/'

/** The request for a `read-resource` or `call-tool` read, in Grok's open session. */
export const encodeMcpRead = (
  sessionId: string,
  command: Extract<Command, { type: 'read-resource' | 'call-tool' }>,
  commandId: string
): Encoded => ({
  connection: stdio,
  bytes: bytes(
    command.type === 'read-resource'
      ? {
          jsonrpc: '2.0',
          id: `${resourcePrefix}${commandId}`,
          method: resourceReadMethod,
          params: { sessionId, server: command.server, uri: command.uri }
        }
      : {
          jsonrpc: '2.0',
          id: `${toolCallPrefix}${commandId}`,
          method: toolCallMethod,
          params: {
            sessionId,
            server: command.server,
            tool: command.tool,
            arguments: command.arguments ?? {}
          }
        }
  )
})

/**
 * The answer to a `read-resource` or `call-tool` read: Grok's reply to the
 * request `encodeMcpRead` wrote. Null for any other frame.
 */
export const mcpReadOutput = (
  frame: { id?: unknown; method?: unknown; result?: unknown; error?: unknown },
  sessionId: string | null
): FoldOutput<Body> | null => {
  if (frame.method !== undefined || typeof frame.id !== 'string') return null
  // Grok answers both with the MCP result inside a `result` of its own.
  const result = (frame.result ?? undefined) as JsonValue | undefined
  const inner =
    typeof result === 'object' && result !== null && !Array.isArray(result)
      ? result['result']
      : undefined
  const refused = (message: string) => ({
    refused: GrokFailure.refusal('grok-failed', frame.error, {
      ...(frame.error === undefined ? { message } : {}),
      ...(sessionId === null ? {} : { sessionId })
    })
  })
  if (frame.id.startsWith(resourcePrefix)) {
    const read = frame.error === undefined ? resourceRead(inner) : null
    return {
      type: 'resource-result',
      commandId: frame.id.slice(resourcePrefix.length),
      result:
        read === null || result === undefined
          ? refused('Grok gave no resource.')
          : { ...read, raw: result }
    }
  }
  if (frame.id.startsWith(toolCallPrefix)) {
    const called = frame.error === undefined ? toolCallResult(inner) : null
    return {
      type: 'tool-call-result',
      commandId: frame.id.slice(toolCallPrefix.length),
      result:
        called === null || result === undefined
          ? refused('Grok gave no tool result.')
          : { ...called, raw: result }
    }
  }
  return null
}
