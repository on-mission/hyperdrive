import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import { select, sift, tryit } from 'radash'
import { z } from 'zod'
import {
  type JsonValue,
  jsonValueSchema,
  parseJsonText
} from '../../events/json.js'
import {
  commandToolSubject,
  type ToolKind,
  TurnFailure
} from '../../events/schema.js'
import { unreachable } from '../../failure.js'
import { citationsOf } from './citations.js'
import type { ServerPiece } from './server-tools.js'
import { mcpStart, serverFinishId, serverStart } from './server-tools.js'

export type AskedQuestion = {
  question: string
  options: string[]
}

export type StreamDelta =
  | { kind: 'text'; index: number; text: string }
  | { kind: 'reasoning'; index: number; text: string }

/**
 * A tool call's input, parsed once by tool name. A shape that does not
 * parse keeps the raw value, rendered in JSON.
 */
export type ToolInput =
  | { kind: 'command'; command: string }
  | { kind: 'path'; path: string }
  | { kind: 'query'; query: string }
  | { kind: 'url'; url: string }
  // Glob and Grep: the pattern names the call; the whole input is shown.
  | { kind: 'pattern'; pattern: string; raw: unknown }
  | {
      kind: 'helper'
      description: string | null
      subagentType: string | null
      raw: unknown
    }
  | { kind: 'questions'; questions: AskedQuestion[]; raw: unknown }
  | { kind: 'raw'; raw: unknown }
  | { kind: 'server'; input: JsonValue }

export type ToolUseBlock = {
  id: string
  name: string
  input: ToolInput
}

export type ToolResultBlock = {
  toolUseId: string
  output: string
  isError: boolean
  content: JsonValue | null
}

type UserContent = SDKUserMessage['message']['content']

type ToolResultParam = Extract<
  Exclude<UserContent, string>[number],
  { type: 'tool_result' }
>

type ToolResultContent = ToolResultParam['content']

const jsonValueOf = (text: string | undefined): JsonValue | undefined => {
  if (text === undefined) return undefined
  const [error, parsed] = tryit(() => parseJsonText(text))()
  if (error !== undefined) return undefined
  const checked = jsonValueSchema.safeParse(parsed)
  return checked.success ? checked.data : undefined
}

const jsonText = (value: unknown): string => {
  const [error, text] = tryit(() => JSON.stringify(value))()
  if (error !== undefined || text === undefined) return ''
  return text
}

/**
 * The helper a message belongs to: its non-empty `parent_tool_use_id`.
 * Null or empty is the root.
 */
export const parentHelper = (message: {
  parent_tool_use_id: string | null
}): string | null =>
  message.parent_tool_use_id === null || message.parent_tool_use_id.length === 0
    ? null
    : message.parent_tool_use_id

export const slashCommand = (text: string): boolean =>
  /^\/[A-Za-z][\w-]*(\s|$)/.test(text.trim())

/** An MCP tool as Claude Code names it: `mcp__<server>__<tool>`. */
export type ClaudeMcpToolName = `mcp__${string}__${string}`

export type ParsedClaudeToolName =
  | { kind: 'mcp'; server: string; tool: string }
  | { kind: 'builtin'; name: string }

const mcpPrefix = 'mcp__'

const mcpSeparator = '__'

const qualifiedMcp = (name: string): name is ClaudeMcpToolName =>
  name.startsWith(mcpPrefix) &&
  name.indexOf(mcpSeparator, mcpPrefix.length) !== -1

/**
 * The one place Claude's tool-name format is read. Any `mcp__` name is an
 * MCP tool; one without a tool part keeps an empty tool.
 */
export const ClaudeToolName = {
  /** Claude's own tool that starts a helper. */
  helper: 'Agent',
  /** Claude's own tool that runs a script of helpers, always in the background. */
  workflow: 'Workflow',
  /** Claude's own tool that writes to a helper, or to another session. */
  sendMessage: 'SendMessage',
  /** Claude's own tool that asks the user a question. */
  question: 'AskUserQuestion',
  mcp: (server: string, tool: string): ClaudeMcpToolName =>
    `${mcpPrefix}${server}${mcpSeparator}${tool}`,
  parse: (name: string): ParsedClaudeToolName => {
    if (!name.startsWith(mcpPrefix)) return { kind: 'builtin', name }
    if (!qualifiedMcp(name)) {
      return { kind: 'mcp', server: name.slice(mcpPrefix.length), tool: '' }
    }
    const cut = name.indexOf(mcpSeparator, mcpPrefix.length)
    return {
      kind: 'mcp',
      server: name.slice(mcpPrefix.length, cut),
      tool: name.slice(cut + mcpSeparator.length)
    }
  }
} as const

const builtinKindOf = (name: string): ToolKind => {
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return 'command'
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      return 'file-change'
    case 'WebSearch':
    case 'WebFetch':
      return 'web-search'
    default:
      return 'other'
  }
}

export const toolKindOf = (name: string): ToolKind => {
  const parsed = ClaudeToolName.parse(name)
  switch (parsed.kind) {
    case 'mcp':
      return 'mcp'
    case 'builtin':
      return builtinKindOf(parsed.name)
    default:
      return unreachable(parsed)
  }
}

const commandInputSchema = z.object({ command: z.string() })

const filePathInputSchema = z.object({ file_path: z.string() })

const notebookInputSchema = z.object({ notebook_path: z.string() })

const searchInputSchema = z.object({ query: z.string() })

const fetchInputSchema = z.object({ url: z.string() })

const patternInputSchema = z.object({ pattern: z.string() })

// Each field stands alone: a bad description still lets subagent_type name
// the helper.
const helperInputSchema = z.object({
  description: z.string().min(1).optional().catch(undefined),
  subagent_type: z.string().min(1).optional().catch(undefined)
})

// A bad question or option is skipped; the rest still count.
const askedOptionSchema = z.object({ label: z.string().min(1) })

const askedQuestionSchema = z.object({
  question: z.string().min(1),
  options: z.array(askedOptionSchema.nullable().catch(null)).catch([])
})

const questionsInputSchema = z.object({
  questions: z.array(askedQuestionSchema.nullable().catch(null))
})

const readInput = <Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
  read: (value: z.output<Schema>) => ToolInput
): ToolInput => {
  const parsed = schema.safeParse(input)
  return parsed.success ? read(parsed.data) : { kind: 'raw', raw: input }
}

export const parseToolInput = (name: string, input: unknown): ToolInput => {
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return readInput(commandInputSchema, input, value => ({
        kind: 'command',
        command: value.command
      }))
    case 'Read':
      return readInput(filePathInputSchema, input, value => ({
        kind: 'path',
        path: value.file_path
      }))
    case 'Edit':
    case 'Write':
      return readInput(filePathInputSchema, input, value => ({
        kind: 'path',
        path: value.file_path
      }))
    case 'NotebookEdit':
      return readInput(notebookInputSchema, input, value => ({
        kind: 'path',
        path: value.notebook_path
      }))
    case 'WebSearch':
      return readInput(searchInputSchema, input, value => ({
        kind: 'query',
        query: value.query
      }))
    case 'WebFetch':
      return readInput(fetchInputSchema, input, value => ({
        kind: 'url',
        url: value.url
      }))
    case 'Glob':
    case 'Grep':
      return readInput(patternInputSchema, input, value => ({
        kind: 'pattern',
        pattern: value.pattern,
        raw: input
      }))
    case ClaudeToolName.helper:
      return readInput(helperInputSchema, input, value => ({
        kind: 'helper',
        description: value.description ?? null,
        subagentType: value.subagent_type ?? null,
        raw: input
      }))
    case ClaudeToolName.question:
      return readInput(questionsInputSchema, input, value => ({
        kind: 'questions',
        questions: sift(value.questions).map(item => ({
          question: item.question,
          options: sift(item.options).map(option => option.label)
        })),
        raw: input
      }))
    default:
      return { kind: 'raw', raw: input }
  }
}

export const toolSubjectOf = (input: ToolInput): string | undefined => {
  switch (input.kind) {
    case 'command':
      return commandToolSubject(input.command) ?? undefined
    case 'path':
      return input.path || undefined
    case 'query':
      return input.query || undefined
    case 'url':
      return input.url || undefined
    case 'pattern':
      return input.pattern || undefined
    case 'helper':
    case 'questions':
    case 'raw':
    case 'server':
      return undefined
    default:
      return unreachable(input)
  }
}

export const toolInputOf = (input: ToolInput): string => {
  switch (input.kind) {
    case 'command':
      return input.command
    case 'path':
      return input.path
    case 'query':
      return input.query
    case 'url':
      return input.url
    case 'helper':
    case 'questions':
    case 'pattern':
    case 'raw':
      return jsonText(input.raw)
    case 'server':
      return jsonText(input.input)
    default:
      return unreachable(input)
  }
}

const textBlocks = (
  content: UserContent | ToolResultContent
): string | null => {
  if (content === undefined) return null
  if (typeof content === 'string') return content
  const parts: string[] = []
  for (const block of content) {
    if (block.type !== 'text') continue
    parts.push(block.text)
  }
  if (parts.length === 0) return null
  return parts.join('')
}

export const userText = (message: {
  message: { content: UserContent }
}): string | null => textBlocks(message.message.content)

const blockText = (content: ToolResultContent): string => {
  if (typeof content === 'string') return content
  const text = textBlocks(content)
  return text ?? ''
}

const contentValue = (content: ToolResultContent): JsonValue | null => {
  if (content === undefined) return null
  const [error, text] = tryit(() => JSON.stringify(content))()
  if (error !== undefined || text === undefined) return null
  return jsonValueOf(text) ?? null
}

/**
 * The tool results in a user message, or null when it carries no
 * tool_result block. A tool_result without an id is skipped, but the
 * message is still a tool-result message.
 */
export const toolResultsOf = (
  message: SDKUserMessage
): ToolResultBlock[] | null => {
  const content = message.message.content
  if (typeof content === 'string') return null
  const blocks = content.flatMap(block =>
    block.type === 'tool_result' ? [block] : []
  )
  if (blocks.length === 0) return null
  return select(
    blocks,
    (block): ToolResultBlock => ({
      toolUseId: block.tool_use_id,
      output: blockText(block.content),
      isError: block.is_error === true,
      content: contentValue(block.content)
    }),
    block => block.tool_use_id.length > 0
  )
}

// `exitCode` wins whenever it is set, even to a non-integer; `exit_code`
// is read only when `exitCode` is absent or null.
const exitCodeSchema = z.union([
  z
    .object({ exitCode: z.number().refine(Number.isInteger) })
    .transform(value => value.exitCode),
  z
    .object({
      exitCode: z.null().optional(),
      exit_code: z.number().refine(Number.isInteger)
    })
    .transform(value => value.exit_code)
])

export const exitCodeOf = (value: unknown): number | undefined => {
  const parsed = exitCodeSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

// A type the pinned SDK does not know yet (a newer `claude` can send one) is
// skipped at runtime; a new SDK type still fails the compile here.
const skipUnknown = (_value: never): void => {}

/**
 * The content-block index a `stream_event` carries for this block.
 *
 * While a response streams, the CLI emits one assistant message per finished
 * block and that message's content holds only the block. `indexInMessage` is
 * its place in that array. `delivered` is how many blocks earlier assistant
 * messages with the same API message id already carried. The sum is the
 * index `content_block_start` / `content_block_delta` used.
 */
const apiBlockIndex = (delivered: number, indexInMessage: number): number =>
  delivered + indexInMessage

const finishPiece = (
  block: Extract<ServerPiece, { phase: 'finish' }>['block'],
  at: { messageId: string; index: number }
): ServerPiece | undefined => {
  const id = serverFinishId(block, at)
  return id.length === 0 ? undefined : { phase: 'finish', id, block }
}

type AssistantText = {
  index: number
  text: string
  citations?: NonNullable<ReturnType<typeof citationsOf>>
}

export const assistantBlocks = (
  message: SDKAssistantMessage,
  delivered: number
): {
  text: AssistantText[]
  reasoning: { index: number; text: string }[]
  tools: { index: number; tool: ToolUseBlock }[]
  servers: ServerPiece[]
  delivered: number
} => {
  const content = message.message.content
  const text: AssistantText[] = []
  const reasoning: { index: number; text: string }[] = []
  const tools: { index: number; tool: ToolUseBlock }[] = []
  const servers: ServerPiece[] = []
  for (const [position, block] of content.entries()) {
    const index = apiBlockIndex(delivered, position)
    switch (block.type) {
      case 'text': {
        const citations = citationsOf(block.citations)
        if (block.text.length === 0 && citations === undefined) break
        text.push({
          index,
          text: block.text,
          ...(citations === undefined ? {} : { citations })
        })
        break
      }
      case 'thinking':
        if (block.thinking.length > 0) {
          reasoning.push({ index, text: block.thinking })
        }
        break
      case 'tool_use':
        tools.push({
          index,
          tool: {
            id: block.id,
            name: block.name,
            input: parseToolInput(block.name, block.input)
          }
        })
        break
      case 'server_tool_use': {
        const [error, raw] = tryit(() => JSON.stringify(block.input))()
        servers.push({
          phase: 'start',
          start: serverStart({
            id: block.id,
            name: block.name,
            input: jsonValueOf(error === undefined ? raw : undefined)
          })
        })
        break
      }
      case 'mcp_tool_use': {
        const [error, raw] = tryit(() => JSON.stringify(block.input))()
        servers.push({
          phase: 'start',
          start: mcpStart({
            id: block.id,
            name: ClaudeToolName.mcp(block.server_name, block.name),
            input: jsonValueOf(error === undefined ? raw : undefined)
          })
        })
        break
      }
      case 'web_search_tool_result':
      case 'web_fetch_tool_result':
      case 'advisor_tool_result':
      case 'code_execution_tool_result':
      case 'bash_code_execution_tool_result':
      case 'text_editor_code_execution_tool_result':
      case 'tool_search_tool_result':
      case 'mcp_tool_result':
      case 'container_upload': {
        const piece = finishPiece(block, {
          messageId: message.message.id,
          index
        })
        if (piece !== undefined) servers.push(piece)
        break
      }
      case 'redacted_thinking':
      case 'compaction':
      case 'fallback':
      case 'mcp_tool_listing':
        break
      default:
        skipUnknown(block)
        break
    }
  }
  return {
    text,
    reasoning,
    tools,
    servers,
    delivered: delivered + content.length
  }
}

export const streamDelta = (
  event: SDKPartialAssistantMessage['event']
): StreamDelta | null => {
  if (event.type !== 'content_block_delta') return null
  const { index, delta } = event
  switch (delta.type) {
    case 'text_delta':
      return delta.text.length === 0
        ? null
        : { kind: 'text', index, text: delta.text }
    case 'thinking_delta':
      return delta.thinking.length === 0
        ? null
        : { kind: 'reasoning', index, text: delta.thinking }
    case 'input_json_delta':
    case 'citations_delta':
    case 'signature_delta':
    case 'compaction_delta':
      return null
    default:
      skipUnknown(delta)
      return null
  }
}

/**
 * What a `content_block_start` frame opens. Text keeps a non-empty prefix
 * (it is not repeated on the deltas). Thinking is only the start signal.
 * A tool waits for the completed assistant `tool_use`, which has the full input.
 */
export type StreamStart =
  | { kind: 'text'; index: number; text: string }
  | { kind: 'reasoning'; index: number }

export const streamStart = (
  event: SDKPartialAssistantMessage['event']
): StreamStart | null => {
  if (event.type !== 'content_block_start') return null
  const { index, content_block: block } = event
  switch (block.type) {
    case 'text':
      return block.text.length === 0
        ? null
        : { kind: 'text', index, text: block.text }
    case 'thinking':
      return { kind: 'reasoning', index }
    case 'tool_use':
    case 'redacted_thinking':
    case 'server_tool_use':
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
    case 'advisor_tool_result':
    case 'code_execution_tool_result':
    case 'bash_code_execution_tool_result':
    case 'text_editor_code_execution_tool_result':
    case 'tool_search_tool_result':
    case 'mcp_tool_use':
    case 'mcp_tool_result':
    case 'container_upload':
    case 'compaction':
    case 'fallback':
    case 'mcp_tool_listing':
      return null
    default:
      skipUnknown(block)
      return null
  }
}

export const askedQuestions = (input: ToolInput): AskedQuestion[] =>
  input.kind === 'questions' ? input.questions : []

export const resultFailed = (message: SDKResultMessage): boolean => {
  if (message.subtype !== 'success') return true
  if (message.is_error) return true
  return (
    message.api_error_status !== undefined && message.api_error_status !== null
  )
}

export const claudeSaid = (text: string, fallback: string): string => {
  const words = text.length > 0 ? text : fallback
  return words.startsWith('Claude') ? words : `Claude: ${words}`
}

export const mcpStartFailure = (
  name: string,
  status: string
): string | null => {
  if (name.length === 0) return null
  if (status === 'failed') return `The MCP server '${name}' failed to start.`
  if (status === 'needs-auth') {
    return `The MCP server '${name}' needs you to sign in.`
  }
  return null
}

export const resultText = (message: SDKResultMessage): string => {
  const prose =
    message.subtype === 'success'
      ? message.result
      : message.errors.filter(line => line.length > 0).join(' ')
  const details: string[] = []
  if (message.subtype !== 'success') {
    const subtype = TurnFailure.vendorCode.name(message.subtype)
    if (subtype !== null) details.push(subtype)
  }
  if (
    message.subtype === 'success' &&
    message.api_error_status !== undefined &&
    message.api_error_status !== null
  ) {
    details.push(String(message.api_error_status))
  }
  if (
    message.subtype !== 'success' &&
    message.startup_failure_reason !== undefined
  ) {
    const reason = TurnFailure.vendorCode.name(message.startup_failure_reason)
    if (reason !== null) details.push(reason)
  }
  const suffix = details.length === 0 ? '' : ` (${details.join(', ')})`
  if (prose.length > 0) return `${claudeSaid(prose, prose)}${suffix}`
  return `Claude could not finish the turn.${suffix}`
}

export const missingConversation = (text: string): boolean =>
  text.toLowerCase().includes('no conversation found')

export const safeTail = (text: string): string =>
  text.replace(/\s+/g, ' ').trim()

export const helperName = (input: ToolInput): string => {
  if (input.kind !== 'helper') return 'Agent'
  const { description, subagentType } = input
  return description ?? subagentType ?? 'Agent'
}

export const uuidLike = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
