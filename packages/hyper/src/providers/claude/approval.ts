import { isAbsolute } from 'node:path'
import type {
  CanUseTool,
  PermissionResult,
  PermissionUpdate
} from '@anthropic-ai/claude-agent-sdk'
import type { BashInput } from '@anthropic-ai/claude-agent-sdk/sdk-tools'
import { tryit } from 'radash'
import { z } from 'zod'
import type { ApprovalChoice, ApprovalSubject } from '../../events/schema.js'
import { unreachable } from '../../failure.js'
import { declinedText } from '../declined-text.js'
import { parseToolInput } from './events.js'

type RequestOptions = Parameters<CanUseTool>[2]

/**
 * The address a fetch asks for and its host, or null when the tool is not a
 * fetch or its address cannot be read. The one place a fetch's address is
 * turned into what the user is shown: `read` takes the host and the address
 * from it.
 */
const fetchTarget = (
  tool: string,
  input: Record<string, unknown>
): { url: string; host: string } | null => {
  if (tool !== 'WebFetch') return null
  const parsed = parseToolInput(tool, input)
  if (parsed.kind !== 'url' || parsed.url.length === 0) return null
  const url = parsed.url
  const [error, address] = tryit(() => new URL(url))()
  if (error !== undefined || address.host.length === 0) return null
  return { url, host: address.host }
}

// A Bash input that asks to run outside the sandbox. The key is checked
// against Claude's own Bash input, so a rename there fails the build.
const sandboxEscapeSchema = z.object({
  dangerouslyDisableSandbox: z.literal(true)
} satisfies Partial<Record<keyof BashInput, z.ZodType>>)

// A file tool's target, shown only as the whole path Claude would touch. A
// relative path does not say which file that is.
const filePath = (
  parsed: ReturnType<typeof parseToolInput>
): [string] | null =>
  parsed.kind === 'path' && isAbsolute(parsed.path) ? [parsed.path] : null

/**
 * Why a request cannot be shown. A fixed word for the raw log only: it is
 * never shown to the user or sent to Claude, and it carries nothing of the
 * request itself.
 */
export type ClaudeUnreadableReason =
  | 'no-tool-use-id'
  | 'mcp'
  | 'sandbox-escape'
  | 'unmapped-tool'
  | 'empty-target'
  | 'relative-path'
  | 'bad-url'
  | 'unreadable-text'

/** A request's subject, or the reason there is none. Never both. */
export type ClaudeSubjectReading =
  | { subject: ApprovalSubject; unreadable: null }
  | { subject: null; unreadable: ClaudeUnreadableReason }

const readable = (value: ApprovalSubject): ClaudeSubjectReading => ({
  subject: value,
  unreadable: null
})

const unreadable = (why: ClaudeUnreadableReason): ClaudeSubjectReading => ({
  subject: null,
  unreadable: why
})

// Why `filePath` gave no path: none was read, or the one read is relative.
const filePathMissing = (
  parsed: ReturnType<typeof parseToolInput>
): ClaudeUnreadableReason =>
  parsed.kind === 'path' && parsed.path.length > 0
    ? 'relative-path'
    : 'empty-target'

// Why `fetchTarget` gave no address: none was read, or the one read is not
// an address with a host.
const fetchTargetMissing = (
  parsed: ReturnType<typeof parseToolInput>
): ClaudeUnreadableReason =>
  parsed.kind === 'url' && parsed.url.length > 0 ? 'bad-url' : 'empty-target'

/**
 * What a permission callback asks about, or why Hyper cannot show the
 * action's target. Requests without a specific target get a generic subject.
 */
const readSubject = (
  tool: string,
  input: Record<string, unknown>,
  options: RequestOptions
): ClaudeSubjectReading => {
  // An MCP tool's request is not shown, whatever the tool is called.
  if (options.mcpServer !== undefined) return unreadable('mcp')
  const parsed = parseToolInput(tool, input)
  switch (tool) {
    case 'Bash':
      // A command that asks to run outside the sandbox is not shown as a
      // plain command.
      if (sandboxEscapeSchema.safeParse(input).success) {
        return unreadable('sandbox-escape')
      }
      return parsed.kind === 'command' && parsed.command.length > 0
        ? readable({ kind: 'command', command: parsed.command })
        : unreadable('empty-target')
    case 'Write':
    case 'Edit':
    case 'NotebookEdit': {
      const paths = filePath(parsed)
      return paths === null
        ? unreadable(filePathMissing(parsed))
        : readable({ kind: 'file-change', paths })
    }
    case 'Read': {
      const paths = filePath(parsed)
      return paths === null
        ? unreadable(filePathMissing(parsed))
        : readable({ kind: 'file-read', paths })
    }
    case 'WebFetch': {
      const target = fetchTarget(tool, input)
      return target === null
        ? unreadable(fetchTargetMissing(parsed))
        : readable({ kind: 'network', host: target.host, url: target.url })
    }
    case 'WebSearch':
      // A search has no host to show. The query is the whole action.
      return parsed.kind === 'query' && parsed.query.length > 0
        ? readable({ kind: 'other', title: `Web search: ${parsed.query}` })
        : unreadable('empty-target')
    default:
      return unreadable('unmapped-tool')
  }
}

/**
 * The text beside a request's subject: Claude's own words, its prompt
 * sentence and why it asked. It never stands in for the subject.
 */
const reason = (options: RequestOptions): string | null => {
  const lines = [options.title, options.decisionReason].filter(
    (line): line is string => typeof line === 'string' && line.length > 0
  )
  return lines.length === 0 ? null : lines.join(' — ')
}

type Destination = PermissionUpdate['destination']

// How long a suggestion would last. Only a settings file outlives the run;
// a command-line rule lasts for this run of Claude, which is the vendor's
// own scope, not a saved one.
const scopeOf = (
  destination: Destination
): Exclude<ApprovalChoice['scope'], 'once'> => {
  switch (destination) {
    case 'session':
      return 'session'
    case 'cliArg':
      return 'vendor'
    case 'localSettings':
    case 'projectSettings':
    case 'userSettings':
      return 'saved'
    default:
      return unreachable(destination)
  }
}

const destinationText = (destination: Destination): string => {
  switch (destination) {
    case 'session':
      return 'for this conversation'
    case 'localSettings':
      return "to this folder's local settings"
    case 'projectSettings':
      return 'to project settings'
    case 'userSettings':
      return 'to user settings'
    case 'cliArg':
      return 'for this run of Claude'
    default:
      return unreachable(destination)
  }
}

// What Claude would do with a rule it adds. A command-line rule is written
// to no file.
const ruleKeptText = (destination: Destination): string =>
  `${destination === 'cliArg' ? 'keep' : 'save'} that rule ${destinationText(destination)}`

// A directory grant adds a folder Claude works in. It is not a promise to
// stop asking there.
const directoriesText = (
  directories: readonly string[],
  destination: Destination
): string => {
  const added = `Claude would add ${directories.join(' and ')} to the folders it works in`
  switch (destination) {
    case 'session':
    case 'cliArg':
      return `${added} ${destinationText(destination)}.`
    case 'localSettings':
    case 'projectSettings':
    case 'userSettings':
      return `${added} and save that ${destinationText(destination)}.`
    default:
      return unreachable(destination)
  }
}

type RuleUpdate = Extract<
  PermissionUpdate,
  { type: 'addRules' | 'replaceRules' | 'removeRules' }
>

// Only an added allow rule stops Claude asking. An added deny or ask rule
// does the opposite, and replacing or removing rules drops ones it has.
const rulesText = (suggestion: RuleUpdate, tool: string): string => {
  // A rule names its tool, so one for another tool says which.
  const rules = suggestion.rules.map(rule =>
    rule.ruleContent === undefined
      ? rule.toolName
      : `${rule.toolName} \`${rule.ruleContent}\``
  )
  const named = rules.join(' and ') || tool
  switch (suggestion.type) {
    case 'addRules': {
      const kept = ruleKeptText(suggestion.destination)
      switch (suggestion.behavior) {
        case 'allow':
          return `Claude would stop asking before ${named} and ${kept}.`
        case 'deny':
          return `Claude would always refuse ${named} and ${kept}.`
        case 'ask':
          return `Claude would always ask before ${named} and ${kept}.`
        default:
          return unreachable(suggestion.behavior)
      }
    }
    case 'replaceRules':
      return `Claude would replace ${suggestion.behavior} rules with ${named} ${destinationText(suggestion.destination)}.`
    case 'removeRules':
      return `Claude would remove ${suggestion.behavior} rules for ${named} ${destinationText(suggestion.destination)}.`
    default:
      return unreachable(suggestion)
  }
}

type SuggestionChoiceId = `suggestion-${number}`

// The one place a suggestion's choice id is made: its place in Claude's
// list, counted from one.
const suggestionChoiceId = (index: number): SuggestionChoiceId =>
  `suggestion-${index + 1}`

const suggestionChoice = (
  suggestion: PermissionUpdate,
  tool: string,
  index: number
): ApprovalChoice => {
  const id = suggestionChoiceId(index)
  const destination = destinationText(suggestion.destination)
  const scope = scopeOf(suggestion.destination)
  switch (suggestion.type) {
    case 'addRules':
    case 'replaceRules':
    case 'removeRules':
      return {
        id,
        origin: 'request',
        effect: 'approve',
        scope,
        remembers: rulesText(suggestion, tool)
      }
    case 'addDirectories':
      return {
        id,
        origin: 'request',
        effect: 'approve',
        scope,
        remembers: directoriesText(
          suggestion.directories,
          suggestion.destination
        )
      }
    case 'setMode':
      return {
        id,
        origin: 'request',
        effect: 'approve',
        scope,
        remembers: `Claude would switch ${destination} to ${suggestion.mode}.`
      }
    case 'removeDirectories':
      return {
        id,
        origin: 'request',
        effect: 'approve',
        scope,
        remembers: `Claude would change its directory permission for ${suggestion.directories.join(' and ')} ${destination}.`
      }
    default:
      return unreachable(suggestion)
  }
}

const choices = (tool: string, options: RequestOptions): ApprovalChoice[] => [
  { id: 'approve-once', origin: 'protocol', effect: 'approve', scope: 'once' },
  {
    id: 'decline',
    origin: 'protocol',
    effect: 'decline',
    scope: 'once',
    takesNote: true
  },
  ...(options.suggestions ?? []).map((item, index) =>
    suggestionChoice(item, tool, index)
  )
]
const read = (
  tool: string,
  input: Record<string, unknown>,
  options: RequestOptions
): ApprovalSubject =>
  readSubject(tool, input, options).subject ?? {
    kind: 'other',
    title: tool || 'Unknown tool'
  }
export type ClaudeApprovalAnswer = {
  reply: PermissionResult
  closing: { outcome: 'approved' | 'declined' }
  interrupt: false
}

/** Pure projection: the caller supplies the request identity from the record. */
export function mapClaudeApproval(input: {
  requestId: string
  turnId: string | null
  helperId?: string | null
  tool: string
  toolInput: Record<string, unknown>
  options: RequestOptions
}) {
  const id = input.options.toolUseID
  const detail = reason(input.options)
  const { signal: _signal, ...options } = input.options
  return {
    type: 'approval.requested' as const,
    approvalId: input.requestId,
    ...(input.turnId === null ? {} : { turnId: input.turnId }),
    ...(input.helperId == null ? {} : { helperId: input.helperId }),
    ...(typeof id === 'string' && id.length > 0 ? { toolCallId: id } : {}),
    subject: read(input.tool, input.toolInput, input.options),
    request: { toolName: input.tool, toolInput: input.toolInput, options },
    ...(detail === null ? {} : { reason: detail }),
    choices: choices(input.tool, input.options)
  }
}

/** Pure conversion of a displayed answer into an SDK callback result. */
export function answerClaudeApproval(input: {
  choiceId: string
  /** Text for the model, sent unchanged as the denial's `message`. */
  note?: string
  toolUseID: string
  toolInput: Record<string, unknown>
  suggestions?: PermissionUpdate[]
}): ClaudeApprovalAnswer | null {
  if (input.choiceId === 'decline')
    return {
      reply: {
        behavior: 'deny',
        message: input.note ?? declinedText,
        toolUseID: input.toolUseID,
        decisionClassification: 'user_reject'
      },
      closing: { outcome: 'declined' },
      interrupt: false
    }
  const match = /^suggestion-([1-9]\d*)$/u.exec(input.choiceId)
  const suggestion =
    match === null ? undefined : input.suggestions?.[Number(match[1]) - 1]
  if (input.choiceId !== 'approve-once' && suggestion === undefined) return null
  return {
    reply: {
      behavior: 'allow',
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      decisionClassification: 'user_temporary',
      ...(suggestion === undefined ? {} : { updatedPermissions: [suggestion] })
    },
    closing: { outcome: 'approved' },
    interrupt: false
  }
}
