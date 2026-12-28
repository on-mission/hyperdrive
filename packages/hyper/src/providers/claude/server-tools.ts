import type { SDKAssistantMessage } from '@anthropic-ai/claude-agent-sdk'
import type { JsonValue } from '../../events/json.js'
import type { ToolBody, ToolKind } from '../../events/schema.js'
import { editorStrReplaceChange } from './changes.js'
import type { ClaudeMcpToolName } from './events.js'
import { stringField } from './fields.js'
import { apiSearchHits } from './hits.js'

// A member the pinned SDK does not know yet (a newer `claude` can send one)
// takes the neutral fallback and is reported as `diagnostic.unmapped`. A new
// SDK member still fails the compile here.
const unknownMember = (_value: never): void => {}

type AssistantBlock = SDKAssistantMessage['message']['content'][number]

type ServerToolName = Extract<
  AssistantBlock,
  { type: 'server_tool_use' }
>['name']

export type ServerFinishBlock = Extract<
  AssistantBlock,
  {
    type:
      | 'web_search_tool_result'
      | 'web_fetch_tool_result'
      | 'code_execution_tool_result'
      | 'bash_code_execution_tool_result'
      | 'text_editor_code_execution_tool_result'
      | 'advisor_tool_result'
      | 'tool_search_tool_result'
      | 'mcp_tool_result'
      | 'container_upload'
  }
>

/** `unmapped` names a vendor value this mapping did not know. */
export type ServerStart = {
  id: string
  name: string
  kind: ToolKind
  input: string
  // What the call is about, where the vendor names it: a web search's
  // query, a web fetch's URL.
  subject?: string
  serverInput?: JsonValue
  unmapped?: string
}

export type ServerFinish = {
  output: string
  failed: boolean
  exitCode?: number
  body: ToolBody
  unmapped?: string
}

export type ServerPiece =
  | { phase: 'start'; start: ServerStart }
  | { phase: 'finish'; id: string; block: ServerFinishBlock }

/** A container upload's call id: its place in the API message. */
type ContainerUploadId = `${string}:container_upload:${number}`

const ContainerUploadId = {
  create: ({
    messageId,
    index
  }: {
    messageId: string
    index: number
  }): ContainerUploadId => `${messageId}:container_upload:${index}`
}

/**
 * The call a finish block closes. A container upload names no call: it is
 * its own start and finish, keyed by its place in the API message (a file
 * id can repeat across uploads).
 */
export const serverFinishId = (
  block: ServerFinishBlock,
  at: { messageId: string; index: number }
): string =>
  block.type === 'container_upload'
    ? ContainerUploadId.create(at)
    : block.tool_use_id

const jsonTextOf = (input: JsonValue | undefined): string => {
  if (input === undefined) return ''
  const text = JSON.stringify(input)
  return text ?? ''
}

const stringOrJson = (input: JsonValue | undefined, key: string): string => {
  const value = stringField(input, key)
  return value === undefined ? jsonTextOf(input) : value
}

const shownInput = (
  name: ServerToolName,
  input: JsonValue | undefined
): string | undefined => {
  switch (name) {
    case 'web_search':
      return stringOrJson(input, 'query')
    case 'web_fetch':
      return stringOrJson(input, 'url')
    case 'code_execution':
    case 'bash_code_execution':
    case 'text_editor_code_execution':
    case 'advisor':
    case 'tool_search_tool_regex':
    case 'tool_search_tool_bm25':
      return jsonTextOf(input)
    default:
      unknownMember(name)
      return undefined
  }
}

const subjectOf = (
  name: ServerToolName,
  input: JsonValue | undefined
): string | undefined => {
  switch (name) {
    case 'web_search':
      return stringField(input, 'query') || undefined
    case 'web_fetch':
      return stringField(input, 'url') || undefined
    case 'code_execution':
    case 'bash_code_execution':
    case 'text_editor_code_execution':
    case 'advisor':
    case 'tool_search_tool_regex':
    case 'tool_search_tool_bm25':
      return undefined
    default:
      unknownMember(name)
      return undefined
  }
}

const kindOfName = (
  name: ServerToolName,
  input: JsonValue | undefined
): ToolKind | undefined => {
  switch (name) {
    case 'web_search':
    case 'web_fetch':
      return 'web-search'
    case 'code_execution':
    case 'bash_code_execution':
      return 'command'
    case 'text_editor_code_execution':
      return stringField(input, 'command') === 'str_replace'
        ? 'file-change'
        : 'other'
    case 'advisor':
    case 'tool_search_tool_regex':
    case 'tool_search_tool_bm25':
      return 'other'
    default:
      unknownMember(name)
      return undefined
  }
}

/** An unknown server tool is kind `other` with its input as JSON text. */
export const serverStart = (block: {
  id: string
  name: ServerToolName
  input: JsonValue | undefined
}): ServerStart => {
  const kind = kindOfName(block.name, block.input)
  const input = shownInput(block.name, block.input)
  const known = kind !== undefined && input !== undefined
  const subject = subjectOf(block.name, block.input)
  return {
    id: block.id,
    name: block.name,
    kind: kind ?? 'other',
    input: input ?? jsonTextOf(block.input),
    ...(subject === undefined ? {} : { subject }),
    ...(block.input === undefined ? {} : { serverInput: block.input }),
    ...(known ? {} : { unmapped: `server_tool_use/${block.name}` })
  }
}

/** `name` is the qualified MCP tool name, `mcp__<server>__<tool>`. */
export const mcpStart = (block: {
  id: string
  name: ClaudeMcpToolName
  input: JsonValue | undefined
}): ServerStart => ({
  id: block.id,
  name: block.name,
  kind: 'mcp',
  input: jsonTextOf(block.input),
  ...(block.input === undefined ? {} : { serverInput: block.input })
})

const exitCodeOfNumber = (value: number): number | undefined =>
  Number.isInteger(value) ? value : undefined

const withExit = (
  output: string,
  failed: boolean,
  code: number | undefined
): ServerFinish => ({
  output,
  failed,
  ...(code === undefined ? {} : { exitCode: code }),
  body: {}
})

/** A result this mapping does not know: no output, not a failure. */
const unmappedFinish = (method: string): ServerFinish => ({
  output: '',
  failed: false,
  body: {},
  unmapped: method
})

const commandFinish = (
  block: Extract<
    ServerFinishBlock,
    { type: 'code_execution_tool_result' | 'bash_code_execution_tool_result' }
  >
): ServerFinish => {
  const content = block.content
  const type: string = content.type
  switch (content.type) {
    case 'code_execution_tool_result_error':
    case 'bash_code_execution_tool_result_error':
      return { output: content.error_code, failed: true, body: {} }
    case 'encrypted_code_execution_result':
      return withExit('', false, exitCodeOfNumber(content.return_code))
    case 'code_execution_result':
    case 'bash_code_execution_result':
      return withExit(
        `${content.stdout}${content.stderr}`,
        false,
        exitCodeOfNumber(content.return_code)
      )
    default:
      unknownMember(content)
      return unmappedFinish(`${block.type}/${type}`)
  }
}

const textOfError = (message: string | null, code: string): string =>
  message !== null && message.length > 0 ? message : code

const editorFinish = (
  block: Extract<
    ServerFinishBlock,
    { type: 'text_editor_code_execution_tool_result' }
  >,
  started: JsonValue | undefined
): ServerFinish => {
  const content = block.content
  const type: string = content.type
  switch (content.type) {
    case 'text_editor_code_execution_tool_result_error':
      return {
        output: textOfError(content.error_message, content.error_code),
        failed: true,
        body: {}
      }
    case 'text_editor_code_execution_view_result':
      return { output: content.content, failed: false, body: {} }
    case 'text_editor_code_execution_create_result':
      return { output: '', failed: false, body: {} }
    case 'text_editor_code_execution_str_replace_result': {
      const path =
        stringField(started, 'path') ?? stringField(started, 'file_path')
      const change = editorStrReplaceChange({
        path,
        before: stringField(started, 'old_str'),
        after: stringField(started, 'new_str'),
        lines: content.lines,
        oldStart: content.old_start,
        oldLines: content.old_lines,
        newStart: content.new_start,
        newLines: content.new_lines
      })
      return {
        output: '',
        failed: false,
        body: change === undefined ? {} : { changes: [change] }
      }
    }
    default:
      unknownMember(content)
      return unmappedFinish(`${block.type}/${type}`)
  }
}

const named = (
  block: ServerFinishBlock
): { name: string; kind: ToolKind; unmapped?: string } => {
  const type: string = block.type
  switch (block.type) {
    case 'web_search_tool_result':
      return { name: 'web_search', kind: 'web-search' }
    case 'web_fetch_tool_result':
      return { name: 'web_fetch', kind: 'web-search' }
    case 'code_execution_tool_result':
      return { name: 'code_execution', kind: 'command' }
    case 'bash_code_execution_tool_result':
      return { name: 'bash_code_execution', kind: 'command' }
    case 'text_editor_code_execution_tool_result':
      return {
        name: 'text_editor_code_execution',
        kind:
          block.content.type === 'text_editor_code_execution_str_replace_result'
            ? 'file-change'
            : 'other'
      }
    case 'mcp_tool_result':
      return { name: 'mcp', kind: 'mcp' }
    case 'advisor_tool_result':
      return { name: 'advisor', kind: 'other' }
    case 'tool_search_tool_result':
      return { name: 'tool_search', kind: 'other' }
    case 'container_upload':
      return { name: 'container_upload', kind: 'other' }
    default:
      unknownMember(block)
      return { name: type, kind: 'other', unmapped: `assistant/${type}` }
  }
}

/** A result with no stored start, under its finish `id`. */
export const unseenStart = (
  block: ServerFinishBlock,
  id: string
): ServerStart => {
  const tool = named(block)
  return {
    id,
    name: tool.name,
    kind: tool.kind,
    input: '',
    ...(tool.unmapped === undefined ? {} : { unmapped: tool.unmapped })
  }
}

const mcpText = (
  content: Extract<ServerFinishBlock, { type: 'mcp_tool_result' }>['content']
): string =>
  typeof content === 'string'
    ? content
    : content.map(block => block.text).join('')

/**
 * A successful web fetch has no output: the fetched document stays on the
 * raw frame.
 */
export const describeServerFinish = (
  block: ServerFinishBlock,
  started: JsonValue | undefined
): ServerFinish => {
  const type: string = block.type
  switch (block.type) {
    case 'web_search_tool_result': {
      if (!Array.isArray(block.content)) {
        return { output: block.content.error_code, failed: true, body: {} }
      }
      const hits = apiSearchHits(block.content)
      return {
        output: '',
        failed: false,
        body: hits === undefined ? {} : { hits }
      }
    }
    case 'web_fetch_tool_result':
      if (block.content.type === 'web_fetch_tool_result_error') {
        return { output: block.content.error_code, failed: true, body: {} }
      }
      return { output: '', failed: false, body: {} }
    case 'code_execution_tool_result':
    case 'bash_code_execution_tool_result':
      return commandFinish(block)
    case 'text_editor_code_execution_tool_result':
      return editorFinish(block, started)
    case 'mcp_tool_result':
      return {
        output: mcpText(block.content),
        failed: block.is_error,
        body: {}
      }
    case 'advisor_tool_result': {
      const content: string = block.content.type
      switch (block.content.type) {
        case 'advisor_tool_result_error':
          return { output: block.content.error_code, failed: true, body: {} }
        case 'advisor_redacted_result':
          return { output: '', failed: false, body: {} }
        case 'advisor_result':
          return { output: block.content.text, failed: false, body: {} }
        default:
          unknownMember(block.content)
          return unmappedFinish(`${type}/${content}`)
      }
    }
    case 'tool_search_tool_result': {
      const content: string = block.content.type
      switch (block.content.type) {
        case 'tool_search_tool_result_error':
          return {
            output: textOfError(
              block.content.error_message,
              block.content.error_code
            ),
            failed: true,
            body: {}
          }
        case 'tool_search_tool_search_result':
          return { output: '', failed: false, body: {} }
        default:
          unknownMember(block.content)
          return unmappedFinish(`${type}/${content}`)
      }
    }
    case 'container_upload':
      return { output: '', failed: false, body: {} }
    default:
      unknownMember(block)
      return unmappedFinish(`assistant/${type}`)
  }
}
