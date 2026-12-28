import type { JsonValue } from '../../events/json.js'
import type { FoldOutput } from '../contract.js'
import { resourceRead, toolCallResult } from '../mcp-result.js'
import { CodexFailure } from './failure.js'
import type { Body } from './state.js'

export const resourceReadMethod = 'mcpServer/resource/read'
export const toolCallMethod = 'mcpServer/tool/call'

/**
 * The answer to a `read-resource` or `call-tool` read: Codex's reply to the
 * request the driver wrote as `command/<commandId>/0`. Null for any other
 * reply.
 */
export const mcpReadOutput = (
  frame: { id?: unknown; result?: unknown; error?: unknown },
  responseMethod: string | undefined,
  sessionId: string
): FoldOutput<Body> | null => {
  if (
    (responseMethod !== resourceReadMethod &&
      responseMethod !== toolCallMethod) ||
    typeof frame.id !== 'string' ||
    !frame.id.startsWith('command/') ||
    !frame.id.endsWith('/0')
  )
    return null
  const commandId = frame.id.slice('command/'.length, -'/0'.length)
  const result = (frame.result ?? undefined) as JsonValue | undefined
  const refused = (message?: string) => ({
    refused: CodexFailure.refusal('codex-mcp-failed', frame.error, {
      sessionId,
      ...(message === undefined ? {} : { message })
    })
  })
  if (responseMethod === resourceReadMethod) {
    const read = frame.error === undefined ? resourceRead(result) : null
    return {
      type: 'resource-result',
      commandId,
      result:
        read ??
        refused(
          frame.error === undefined ? 'Codex gave no resource.' : undefined
        )
    }
  }
  const called = frame.error === undefined ? toolCallResult(result) : null
  return {
    type: 'tool-call-result',
    commandId,
    result:
      called ??
      refused(
        frame.error === undefined ? 'Codex gave no tool result.' : undefined
      )
  }
}
