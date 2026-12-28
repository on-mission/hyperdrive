import { createHash } from 'node:crypto'
import { isEqual, isObject } from 'radash'
import { Patch } from '../../events/bodies.js'
import type { JsonValue } from '../../events/json.js'
import type {
  Citation,
  FileChange,
  ImageRef,
  PlanStep,
  Resource,
  SearchHit,
  SessionEventInput,
  ToolBody,
  ToolPage,
  ToolStatus
} from '../../events/schema.js'
import { unreachable } from '../../failure.js'
import type {
  AgentMessageItem,
  AsyncAgentQuestion,
  CodexPlanStep,
  ImageGenerationItem,
  SubAgentItem,
  ToolItem,
  UserMessageItem,
  VendorFileChange
} from './notifications.js'
import type { CodexThreadId } from './protocol.js'

type TextCompleted = Extract<SessionEventInput, { type: 'text.completed' }>

export type { Citation, VendorFileChange }

export type TextLabel = NonNullable<TextCompleted['label']>

export type DynamicContent =
  | { type: 'inputText'; text: string }
  | { type: 'inputImage'; imageUrl: string }
  | { type: 'other' }

/** Vendor error text as exposed by the direct and keeper paths. */
export const visibleError = (message: string): string => {
  return message.length > 0 ? message : 'Codex reported an error.'
}

const blank = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value.length === 0 ? null : value

const listed = <T>(items: readonly T[]): T[] | undefined =>
  items.length === 0 ? undefined : [...items]

/**
 * `commentary` and `partial_answer` pass through. Null, absent, or an
 * unrecognized phase is `final_answer`. The value is never null.
 */
export const messageLabel = (phase: TextLabel | null | undefined): TextLabel =>
  phase === 'commentary' || phase === 'partial_answer' ? phase : 'final_answer'

/** An agent item's label so far, and whether any frame carried a phase. */
export type AgentLabel = { label: TextLabel; phased: boolean }

/**
 * The label after one more frame of an agent item. A frame with a phase
 * sets it. A frame without one keeps the phase an earlier frame carried,
 * so a null completion does not turn `commentary` into `final_answer`.
 * With no phase on any frame yet, the label is `final_answer`.
 */
export const agentLabel = (
  previous: AgentLabel | undefined,
  phase: TextLabel | null | undefined
): AgentLabel => {
  if (phase !== null && phase !== undefined) {
    return { label: messageLabel(phase), phased: true }
  }
  if (previous?.phased === true) return previous
  return { label: 'final_answer', phased: false }
}

export const messageDelivery = (
  delivery: 'async' | null | undefined
): 'async' | undefined => (delivery === 'async' ? 'async' : undefined)

/**
 * An agent item's delivery after one more frame. A frame that carries
 * delivery replaces it. A frame that omits it keeps what an earlier frame
 * set, so a completion without delivery does not clear `async`.
 */
export const agentDelivery = (
  previous: 'async' | undefined,
  delivery: 'async' | null | undefined
): 'async' | undefined =>
  delivery == null ? previous : messageDelivery(delivery)

export const citationsOf = (
  citation: AgentMessageItem['memoryCitation']
): Citation[] | undefined => {
  if (citation == null) return undefined
  return listed(
    citation.entries.flatMap(entry => {
      if (entry.path.length === 0) return []
      const note = blank(entry.note)
      return [
        {
          path: entry.path,
          lineStart: entry.lineStart,
          lineEnd: entry.lineEnd,
          ...(note === null ? {} : { note })
        }
      ]
    })
  )
}

/**
 * An agent item's citations after one more frame. A frame that carries a
 * memory citation replaces them. A frame that omits it keeps what an
 * earlier frame set, so a completion without one does not clear them.
 */
export const agentCitations = (
  previous: Citation[] | undefined,
  citation: AgentMessageItem['memoryCitation']
): Citation[] | undefined =>
  citation == null ? previous : citationsOf(citation)

const mappedEscape = (char: string): string => {
  switch (char) {
    case 'a':
      return '\u0007'
    case 'b':
      return '\b'
    case 't':
      return '\t'
    case 'n':
      return '\n'
    case 'v':
      return '\v'
    case 'f':
      return '\f'
    case 'r':
      return '\r'
    default:
      return char
  }
}

// A three-digit octal byte, one named escape, or a run of plain text.
const quotedPiece = /\\([0-7]{3})|\\([\s\S])|([^\\]+)/g

/**
 * The path inside git's C-style quotes. `\ooo` is one raw byte, so a
 * non-ASCII name arrives as its UTF-8 bytes; the whole byte sequence is
 * read back as UTF-8 once every escape is decoded.
 */
const unescapeQuoted = (body: string): string =>
  Buffer.concat(
    [...body.matchAll(quotedPiece)].map(([, octal, named, plain]) => {
      if (octal !== undefined) return Buffer.from([Number.parseInt(octal, 8)])
      if (named !== undefined) return Buffer.from(mappedEscape(named), 'utf8')
      return Buffer.from(plain ?? '', 'utf8')
    })
  ).toString('utf8')

// The quoted body runs to the first unescaped `"`. Each step consumes a
// plain character or one whole escape, so the match is linear and never
// recurses per character.
const quotedBody = /^"((?:[^"\\]|\\[\s\S])*)"/

/**
 * The path token after `--- ` or `+++ `, decoded when git quoted it.
 * An unterminated quote has no path.
 */
const pathToken = (rest: string): string | null => {
  if (rest.startsWith('"')) {
    const body = quotedBody.exec(rest)?.[1]
    if (body === undefined) return null
    const decoded = unescapeQuoted(body)
    return decoded.length === 0 ? null : decoded
  }
  const split = rest.search(/[\t ]/)
  const token = split === -1 ? rest : rest.slice(0, split)
  return token.length === 0 ? null : token
}

const lineAt = (text: string): { line: string; rest: string } => {
  const at = text.indexOf('\n')
  if (at === -1) return { line: text, rest: '' }
  return { line: text.slice(0, at), rest: text.slice(at + 1) }
}

/**
 * One `diff --git` header in front of a `--- ` diff. The b-path is the
 * token on the vendor `+++ ` line. Both vendor lines stay as sent.
 * No `+++ ` line means there is no diff to store.
 */
const prefixedHeader = (diff: string): string | null => {
  const first = lineAt(diff)
  if (!first.line.startsWith('--- ')) return null
  const removed = pathToken(first.line.slice(4))
  if (removed === null) return null
  const second = lineAt(first.rest)
  if (!second.line.startsWith('+++ ')) return null
  const added = pathToken(second.line.slice(4))
  if (added === null) return null
  return `diff --git ${Patch.quotePath(removed)} ${Patch.quotePath(added)}\n${diff}`
}

const patchNames = (
  path: string,
  next: string
): { header: string; before: string; after: string } => {
  const before = Patch.quotePath(`a/${path}`)
  const after = Patch.quotePath(`b/${next}`)
  return {
    header: `diff --git ${before} ${after}\n`,
    before,
    after
  }
}

/** A rename's new path. Absent, null, or empty stays the original path. */
const nextPath = (change: VendorFileChange): string => {
  if (change.kind.type !== 'update') return change.path
  const move = blank(change.kind.move_path)
  return move === null ? change.path : move
}

/**
 * A bare update hunk has no file header. `path` is the old path and
 * `next` is `move_path` when Codex sent one. The hunks stay as sent.
 */
const bareUpdate = (path: string, next: string, diff: string): string => {
  const names = patchNames(path, next)
  return `${names.header}--- ${names.before}\n+++ ${names.after}\n${diff}`
}

const updateSection = (change: VendorFileChange): string | null => {
  const diff = change.diff
  if (diff.startsWith('diff --git ')) return diff
  if (diff.startsWith('--- ')) return prefixedHeader(diff)
  return bareUpdate(change.path, nextPath(change), diff)
}

const splitBody = (
  body: string
): { lines: readonly string[]; trailingNewline: boolean } => {
  if (body.length === 0) return { lines: [], trailingNewline: true }
  const trailingNewline = body.endsWith('\n')
  const core = trailingNewline ? body.slice(0, -1) : body
  return { lines: core.split('\n'), trailingNewline }
}

/** T3's add/delete wrap, including the zero-line hunk for an empty body. */
const wrappedBody = (kind: 'add' | 'delete', body: string): string => {
  if (body.length === 0) {
    return kind === 'add' ? '@@ -0,0 +1,0 @@\n' : '@@ -1,0 +0,0 @@\n'
  }
  const { lines, trailingNewline } = splitBody(body)
  const count = lines.length
  const header =
    kind === 'add' ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`
  const marked = lines
    .map(line => `${kind === 'add' ? '+' : '-'}${line}`)
    .join('\n')
  const missing = trailingNewline ? '' : '\\ No newline at end of file\n'
  return `${header}\n${marked}\n${missing}`
}

const wrapped = (
  path: string,
  kind: 'add' | 'delete',
  body: string
): string => {
  const names = patchNames(path, path)
  const before = kind === 'add' ? '/dev/null' : names.before
  const after = kind === 'delete' ? '/dev/null' : names.after
  const hunks = wrappedBody(kind, body)
  return `${names.header}--- ${before}\n+++ ${after}\n${hunks}`
}

/** Every section ends with a newline. A vendor patch is not re-quoted. */
const ended = (section: string): string =>
  section.endsWith('\n') ? section : `${section}\n`

const keepDiff = (diff: string | null): string | undefined => {
  if (diff === null) return undefined
  const stored = Patch.store(diff)
  return stored === null ? undefined : stored
}

const diffOf = (change: VendorFileChange): string | undefined => {
  switch (change.kind.type) {
    case 'add':
    case 'delete':
      return keepDiff(
        ended(wrapped(change.path, change.kind.type, change.diff))
      )
    case 'update': {
      const section = updateSection(change)
      return keepDiff(section === null ? null : ended(section))
    }
    default:
      return unreachable(change.kind)
  }
}

const fileChangeOf = (change: VendorFileChange): FileChange | null => {
  if (change.path.length === 0) return null
  const diff = diffOf(change)
  const body = diff === undefined ? {} : { diff }
  switch (change.kind.type) {
    case 'add':
    case 'delete':
      return { path: change.path, kind: change.kind.type, ...body }
    case 'update': {
      const moveTo = blank(change.kind.move_path)
      return {
        path: change.path,
        kind: 'update',
        ...(moveTo === null ? {} : { moveTo }),
        ...body
      }
    }
    default:
      return unreachable(change.kind)
  }
}

/** Codex file changes. Counts and before/after are omitted: Codex has neither. */
export const fileChanges = (
  changes: readonly VendorFileChange[]
): FileChange[] | undefined =>
  listed(
    changes.flatMap(change => {
      const mapped = fileChangeOf(change)
      return mapped === null ? [] : [mapped]
    })
  )

const stringField = (value: JsonValue | undefined): string | undefined =>
  typeof value === 'string' ? value : undefined

const jsonField = (
  element: { [key: string]: JsonValue },
  key: 'title' | 'url' | 'snippet'
): JsonValue | undefined => element[key]

/** String title, url, and snippet only. An element with none is dropped. */
export const searchHits = (
  results: readonly JsonValue[] | null | undefined
): SearchHit[] | undefined => {
  if (results == null) return undefined
  return listed(
    results.flatMap(element => {
      if (
        typeof element !== 'object' ||
        element === null ||
        Array.isArray(element)
      ) {
        return []
      }
      const title = stringField(jsonField(element, 'title'))
      const url = stringField(jsonField(element, 'url'))
      const snippet = stringField(jsonField(element, 'snippet'))
      if (title === undefined && url === undefined && snippet === undefined) {
        return []
      }
      return [
        {
          ...(title === undefined ? {} : { title }),
          ...(url === undefined ? {} : { url }),
          ...(snippet === undefined ? {} : { snippet })
        }
      ]
    })
  )
}

export const userImages = (
  content: readonly UserMessageItem['content'][number][]
): ImageRef[] | undefined =>
  listed(
    content.flatMap((part): ImageRef[] => {
      switch (part.type) {
        case 'localImage': {
          const path = blank(part.path)
          return path === null ? [] : [{ path }]
        }
        case 'image': {
          const url = blank(part.url)
          return url === null ? [] : [{ url }]
        }
        case 'text':
        case 'audio':
        case 'localAudio':
        case 'skill':
        case 'mention':
          return []
        default:
          return unreachable(part)
      }
    })
  )

export const viewedImage = (path: string): ImageRef | undefined => {
  const located = blank(path)
  return located === null ? undefined : { path: located }
}

export type GeneratedImage =
  | { status: 'completed'; image?: ImageRef; unrecognized?: string }
  | { status: Exclude<ToolStatus, 'completed'> }

export const generatedImage = (
  item: Pick<
    ImageGenerationItem,
    'status' | 'savedPath' | 'revisedPrompt' | 'failure' | 'result'
  >
): GeneratedImage => {
  if (item.failure != null || item.status === 'failed') {
    return { status: 'failed' }
  }
  if (item.status === 'cancelled') return { status: 'stopped' }
  // A status other than completed still keeps the image (openai/codex#28422),
  // but the vendor's word for it is carried so it is not silently lost.
  const unrecognized =
    item.status === 'completed' ? {} : { unrecognized: item.status }
  const path = blank(item.savedPath)
  const data = blank(item.result)
  const prompt = blank(item.revisedPrompt)
  const described = prompt === null ? {} : { prompt }
  // The saved file and the bytes are one image. Codex names no media type.
  const image: ImageRef | undefined =
    path !== null
      ? { path, ...(data === null ? {} : { data }), ...described }
      : data !== null
        ? { data, ...described }
        : undefined
  return {
    status: 'completed',
    ...(image === undefined ? {} : { image }),
    ...unrecognized
  }
}

/**
 * The page an MCP server declared for this call's tool, as Codex reports it
 * on the item: `mcpAppUi` when the tool also states a display mode, else
 * `mcpAppResourceUri`. Codex does not pass the tool's own declaration.
 */
export const mcpPage = (
  item: Pick<
    Extract<ToolItem, { type: 'mcpToolCall' }>,
    'server' | 'tool' | 'mcpAppUi' | 'mcpAppResourceUri'
  >
): ToolPage | undefined => {
  const uri = blank(item.mcpAppUi?.resourceUri) ?? blank(item.mcpAppResourceUri)
  if (uri === null) return undefined
  const display = item.mcpAppUi?.preferredModelDisplayMode
  return {
    kind: 'resource',
    server: item.server,
    tool: item.tool,
    uri,
    ...(display === undefined ? {} : { display })
  }
}

/** A hosted app's resource address. `fileId` is not a locator and is not read here. */
export const mcpResource = (
  item: Pick<Extract<ToolItem, { type: 'mcpToolCall' }>, 'appContext'>
): Resource | undefined => {
  const uri = blank(item.appContext?.resourceUri)
  return uri === null ? undefined : { uri }
}

const inlineImage = /^data:image\/(png|jpeg|gif|webp);base64,([\s\S]+)$/

/**
 * A `data:image/<png|jpeg|gif|webp>;base64,` url becomes its bytes. Every
 * other url, other `data:` urls included, stays a url.
 */
const imageOf = (imageUrl: string): ImageRef => {
  const inline = inlineImage.exec(imageUrl)
  if (inline === null) return { url: imageUrl }
  const [, subtype, data] = inline
  if (subtype === undefined || data === undefined) return { url: imageUrl }
  return { data, mediaType: `image/${subtype}` }
}

/** `inputText` joins into output. `inputImage.imageUrl` is an image. */
export const dynamicBody = (
  items: readonly DynamicContent[] | null | undefined
): { output: string; images?: ImageRef[] } => {
  const list = items ?? []
  const output = list
    .flatMap(item => (item.type === 'inputText' ? [item.text] : []))
    .join('')
  const images = listed(
    list.flatMap(item =>
      item.type === 'inputImage' && item.imageUrl.length > 0
        ? [imageOf(item.imageUrl)]
        : []
    )
  )
  return { output, ...(images === undefined ? {} : { images }) }
}

const planStepStatus = (
  status: CodexPlanStep['status']
): PlanStep['status'] => {
  switch (status) {
    case 'pending':
      return 'pending'
    case 'inProgress':
      return 'in_progress'
    case 'completed':
      return 'completed'
    default:
      return unreachable(status)
  }
}

export const planSteps = (plan: readonly CodexPlanStep[]): PlanStep[] =>
  plan.map(step => ({ text: step.step, status: planStepStatus(step.status) }))

/** What a `tool.completed` for one item carried. */
export type ToolCompletion = {
  status: ToolStatus
  output: string
  exitCode: number | null
  body: ToolBody
}

/**
 * A completion's identity, at a fixed size however long its output is: equal
 * for the same status, output, exit code and bodies. Bodies compare in order,
 * their keys in any order. An absent body and an empty one differ, as they do
 * in the written event.
 */
export const completionDigest = ({
  status,
  output,
  exitCode,
  body
}: ToolCompletion): string =>
  createHash('sha256')
    .update(
      JSON.stringify([status, output, exitCode, body], (_key, value) =>
        isObject(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([left], [right]) =>
                left < right ? -1 : 1
              )
            )
          : value
      )
    )
    .digest('hex')

/**
 * What a completed agent message carried: its `text.completed` fields
 * and the async question it asked, when it asked one.
 */
export type TextCompletion = Pick<
  TextCompleted,
  'text' | 'delivery' | 'citations'
> & { label: TextLabel; question?: AsyncAgentQuestion }

/**
 * Whether a later completion for the same item carries nothing the
 * earlier one did not: the same text, label, delivery, citations and
 * question. An absent citation list and an empty one differ. A repeat
 * that now asks a question, or asks a different one, is not the same,
 * so the question is not dropped.
 */
export const sameTextCompletion = (
  previous: TextCompletion,
  next: TextCompletion
): boolean =>
  previous.text === next.text &&
  previous.label === next.label &&
  previous.delivery === next.delivery &&
  isEqual(previous.citations, next.citations) &&
  isEqual(previous.question, next.question)

/**
 * What one agent-message completion does. A closed turn takes nothing:
 * the turn settled its text when it closed. A repeat that carries
 * nothing new takes nothing. Otherwise the completion is written, and it
 * asks only when it carries a question the prior completion did not
 * ask, so a repeat that changed only its text asks nothing again.
 */
export const textCompletionStep = (input: {
  turnOpen: boolean
  prior: TextCompletion | undefined
  next: TextCompletion
}): { write: boolean; ask: boolean } => {
  const { turnOpen, prior, next } = input
  if (!turnOpen) return { write: false, ask: false }
  if (prior !== undefined && sameTextCompletion(prior, next)) {
    return { write: false, ask: false }
  }
  return {
    write: true,
    ask: next.question !== undefined && !isEqual(next.question, prior?.question)
  }
}

/**
 * One helper event from a `subAgentActivity` item.
 *
 * `name` is `agentPath` when Codex sent a non-blank path. There is no
 * name field. `kind` is the lifecycle, not a status field: `completed`
 * → outcome `completed`, `interrupted` → outcome `stopped`. Codex sends
 * one `completed` per child turn; `interacted` starts another turn on the
 * same child, so it is a start too: it reopens a helper an earlier
 * `completed` closed. An unknown kind is not a start or a finish. Whether
 * the helper is already open is the runtime's to decide, not this
 * mapping's.
 * Hand-written: `outcome` is narrower than `helper.completed`'s on purpose.
 */
export type HelperNotice =
  | { type: 'helper.started'; helperId: CodexThreadId; name?: string }
  | {
      type: 'helper.completed'
      helperId: CodexThreadId
      outcome: 'completed' | 'stopped'
    }

export const subAgentNotice = (
  item: Pick<SubAgentItem, 'agentThreadId' | 'kind' | 'agentPath'>
): HelperNotice | null => {
  switch (item.kind) {
    case 'started':
    case 'interacted': {
      const name = blank(item.agentPath)
      return {
        type: 'helper.started',
        helperId: item.agentThreadId,
        ...(name === null ? {} : { name })
      }
    }
    case 'completed':
    case 'interrupted':
      return {
        type: 'helper.completed',
        helperId: item.agentThreadId,
        outcome: item.kind === 'completed' ? 'completed' : 'stopped'
      }
    case null:
      return null
    default:
      return unreachable(item.kind)
  }
}
