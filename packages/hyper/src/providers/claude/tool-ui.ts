import type { JsonValue } from '../../events/json.js'
import type { Command, FoldOutput } from '../contract.js'
import { resourceRead, toolCallResult } from '../mcp-result.js'
import { ClaudeFailure } from './failure.js'
import { claudeMcpToolName } from './mcp-tools.js'
import type { Body } from './state.js'

const resourcePrefix = 'resource/'
const toolCallPrefix = 'toolcall/'

/** The worker control frame for a `read-resource` or `call-tool` read. */
export const mcpReadControl = (
  command: Extract<Command, { type: 'read-resource' | 'call-tool' }>,
  commandId: string
) =>
  command.type === 'read-resource'
    ? {
        kind: 'control',
        id: `${resourcePrefix}${commandId}`,
        method: 'mcpReadResource',
        value: { server: command.server, uri: command.uri }
      }
    : {
        kind: 'control',
        id: `${toolCallPrefix}${commandId}`,
        method: 'mcpCall',
        value: {
          tool: claudeMcpToolName(command.server, command.tool),
          ...(command.arguments === undefined
            ? {}
            : { arguments: command.arguments })
        }
      }

/** The command id of a read's control frame, or null for any other id. */
export const mcpReadId = (
  id: string
): { kind: 'resource' | 'toolcall'; commandId: string } | null =>
  id.startsWith(resourcePrefix)
    ? { kind: 'resource', commandId: id.slice(resourcePrefix.length) }
    : id.startsWith(toolCallPrefix)
      ? { kind: 'toolcall', commandId: id.slice(toolCallPrefix.length) }
      : null

/** The worker's answer to a read's control frame. */
export const mcpReadOutput = (
  frame: { [key: string]: unknown },
  sessionId: string
): FoldOutput<Body> => {
  const read = mcpReadId(String(frame['id']))
  const commandId = read?.commandId ?? ''
  const answer =
    frame['kind'] === 'control-result'
      ? ((frame['result'] ?? undefined) as JsonValue | undefined)
      : undefined
  const failed = frame['kind'] === 'control-error'
  const refused = (message: string) => ({
    refused: ClaudeFailure.refusal('claude-mcp-failed', failed ? frame : null, {
      sessionId,
      ...(failed ? {} : { message })
    })
  })
  if (read?.kind === 'resource')
    return {
      type: 'resource-result',
      commandId,
      result: resourceRead(answer) ?? refused('Claude gave no resource.')
    }
  return {
    type: 'tool-call-result',
    commandId,
    result: toolCallResult(answer) ?? refused('Claude gave no tool result.')
  }
}
