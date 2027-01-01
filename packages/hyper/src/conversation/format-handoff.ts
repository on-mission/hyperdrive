import type { JsonValue } from '../events/json.js'
import type { ImageRef } from '../events/schema.js'
import type { TurnId } from '../events/turn-id.js'
import { withImageReferences } from './image-text.js'
import type { ConversationItem } from './items.js'
export const earlierConversationEnd =
  '[End of the earlier conversation. The next message follows.]'

import type { ConversationPart } from './turns.js'
import { finishWork } from './work.js'

/** How to shorten a handoff. What is left out has its default. */
export type HandoffLimits = {
  messageChars?: number | undefined
  answerChars?: number | undefined
  recentToolCalls?: number | undefined
  toolArgsChars?: number | undefined
  toolResultChars?: number | undefined
  firstTurns?: number | undefined
  middleTurns?: number | undefined
  lastTurns?: number | undefined
}

/**
 * A handoff is a message to a new agent, not a copy of the log. Whole, a long
 * conversation is far more than the last agent still had in context.
 */
export const defaultHandoffLimits: Readonly<
  Record<keyof HandoffLimits, number>
> = {
  messageChars: 1500,
  answerChars: 3000,
  recentToolCalls: 10,
  toolArgsChars: 2000,
  toolResultChars: 500,
  firstTurns: 5,
  middleTurns: 15,
  lastTurns: 40
}

const noLimits: Readonly<Record<keyof HandoffLimits, number>> = {
  messageChars: Infinity,
  answerChars: Infinity,
  recentToolCalls: Infinity,
  toolArgsChars: Infinity,
  toolResultChars: Infinity,
  firstTurns: Infinity,
  middleTurns: 0,
  lastTurns: 0
}

type HandoffText = { text: string; images?: readonly ImageRef[] | undefined }

/** What a handoff reads of a conversation's parts. */
export type HandoffPart =
  | {
      kind: 'turn'
      id: TurnId
      messages: readonly HandoffText[]
      final: { text: string } | null
      tools?: readonly {
        name: string
        details?:
          | {
              arguments: string
              result?: JsonValue | undefined
              position: number
              argumentsOmitted?: number | undefined
              resultOmitted?: number | undefined
            }
          | undefined
      }[]
    }
  | { kind: 'summary'; replaces: readonly TurnId[]; text: string }
  | { kind: 'harness-summary'; text: string }
  /** Where the harness last compacted: the turns that follow are active. */
  | {
      kind: 'compacted'
      /** Whether turns before it are left out. */
      earlier: boolean
      summary?: { text: string } | undefined
    }
  | {
      kind: 'between'
      items: readonly (
        | ({ kind: 'message' } & HandoffText)
        | { kind: Exclude<ConversationItem['kind'], 'message'> }
      )[]
    }

/** Format a caller-selected conversation into Hyper's default handoff. */
export const formatHandoffInSteps = function* (
  parts: readonly HandoffPart[],
  options: {
    /** `false` leaves nothing out and cuts nothing. */
    limits?: HandoffLimits | false
    summary?:
      | string
      | { text: string; from: TurnId; to: TurnId; source?: 'caller' | 'agent' }
      | null
  } = {},
  cooperative = true
): Generator<
  void,
  {
    text: string
    included: TurnId[]
    leftOut: { from: TurnId; to: TurnId; count: number }[]
  }
> {
  const turns: Extract<HandoffPart, { kind: 'turn' }>[] = []
  let newestHarness = -1
  for (const [position, part] of parts.entries()) {
    if (part.kind === 'turn') turns.push(part)
    else if (part.kind === 'harness-summary') newestHarness = position
    if (cooperative) yield
  }
  const defaults = options.limits === false ? noLimits : defaultHandoffLimits
  const limits = options.limits || {}
  const first = limits.firstTurns ?? defaults.firstTurns
  const middleCount = limits.middleTurns ?? defaults.middleTurns
  const last = limits.lastTurns ?? defaults.lastTurns
  const messageChars = limits.messageChars ?? defaults.messageChars
  const answerChars = limits.answerChars ?? defaults.answerChars
  const selected = new Set<number>()
  if (turns.length <= first + middleCount + last)
    turns.forEach((_, i) => {
      selected.add(i)
    })
  else {
    for (let i = 0; i < first; i++) selected.add(i)
    for (let i = turns.length - last; i < turns.length; i++) selected.add(i)
    const middle = turns.length - first - last
    for (let i = 0; i < middleCount; i++)
      selected.add(first + Math.floor(((i + 0.5) * middle) / middleCount))
  }
  const included: TurnId[] = []
  const leftOut: { from: TurnId; to: TurnId; count: number }[] = []
  const lines: string[] = []
  let callerSummary: string | undefined
  if (options.summary != null) {
    const supplied =
      typeof options.summary === 'string'
        ? options.summary
        : options.summary.text
    const from =
      typeof options.summary === 'string' ? turns[0]?.id : options.summary.from
    const to =
      typeof options.summary === 'string'
        ? turns.at(-1)?.id
        : options.summary.to
    if (
      typeof options.summary !== 'string' &&
      options.summary.source === 'caller'
    )
      callerSummary = supplied
    else
      lines.push(
        `[Summary of ${from ?? '?'} to ${to ?? '?'}, written by the agent itself]`,
        supplied,
        ''
      )
  }
  if (callerSummary === undefined || parts.length > 0) lines.push('[Turns]')
  function* messageText(message: HandoffText) {
    const text = marked(
      yield* clipText(message.text, messageChars, cooperative)
    )
    return withImageReferences(text, message.images)
  }
  let index = 0
  let gap: { from: TurnId; to: TurnId; count: number } | undefined
  const flush = () => {
    if (gap !== undefined) {
      leftOut.push(gap)
      lines.push(`[${gap.count} turns left out: ${gap.from} to ${gap.to}]`)
      gap = undefined
    }
  }
  for (const [partIndex, part] of parts.entries()) {
    if (cooperative) yield
    if (part.kind === 'harness-summary' && partIndex !== newestHarness) continue
    if (part.kind === 'turn') {
      if (!selected.has(index++)) {
        if (gap === undefined) gap = { from: part.id, to: part.id, count: 1 }
        else {
          gap.to = part.id
          gap.count++
        }
        continue
      }
      flush()
      included.push(part.id)
      let first = true
      for (const message of part.messages) {
        if (cooperative) yield
        lines.push(
          `${first ? part.id : '  '} user: ${yield* messageText(message)}`
        )
        first = false
      }
      if (part.final !== null)
        lines.push(
          `${first ? part.id : '  '} agent: ${marked(yield* clipText(part.final.text, answerChars, cooperative))}`
        )
    } else {
      flush()
      if (part.kind === 'summary')
        lines.push(
          `[Summary of ${part.replaces[0] ?? '?'} to ${part.replaces.at(-1) ?? '?'}, made earlier]`,
          part.text
        )
      else if (part.kind === 'harness-summary')
        lines.push('[Summary by the harness]', part.text)
      else if (part.kind === 'compacted') {
        if (part.earlier)
          lines.push(
            '[Earlier turns left out: the harness had compacted the conversation]'
          )
        if (part.summary !== undefined)
          lines.push('[Summary by the harness]', part.summary.text)
      } else
        for (const item of part.items) {
          if (cooperative) yield
          if (item.kind === 'message')
            lines.push(`user: ${yield* messageText(item)}`)
        }
    }
  }
  flush()
  const toolCount = limits.recentToolCalls ?? defaults.recentToolCalls
  type Tool = NonNullable<
    Extract<HandoffPart, { kind: 'turn' }>['tools']
  >[number]
  const recent: ({ name: string } & NonNullable<Tool['details']>)[] = []
  if (toolCount > 0) {
    for (const turn of turns) {
      for (const tool of turn.tools ?? []) {
        if (cooperative) yield
        if (tool.details === undefined) continue
        const call = { name: tool.name, ...tool.details }
        if (toolCount === Infinity) recent.push(call)
        else {
          const at = recent.findIndex(
            previous => previous.position > call.position
          )
          if (at < 0) recent.push(call)
          else recent.splice(at, 0, call)
          if (recent.length > toolCount) recent.shift()
        }
      }
    }
    if (toolCount === Infinity) recent.sort((a, b) => a.position - b.position)
  }
  if (recent.length > 0) {
    lines.push('', 'Recent tool calls')
    for (const call of recent) {
      if (cooperative) yield
      lines.push(
        '',
        call.name,
        `Arguments: ${marked(yield* clipText(call.arguments, limits.toolArgsChars ?? defaults.toolArgsChars, cooperative), call.argumentsOmitted)}`,
        `Result: ${call.result === undefined ? 'No result recorded.' : marked(yield* clipToolInSteps(call.result, limits.toolResultChars ?? defaults.toolResultChars, cooperative), call.resultOmitted)}`
      )
    }
  }
  lines.push(earlierConversationEnd)
  const text = lines.join('\n')
  return {
    text:
      callerSummary === undefined
        ? text
        : `${callerSummary}${callerSummary.endsWith('\n') ? '' : '\n'}${text}`,
    included,
    leftOut
  }
}

export const formatHandoff = (
  parts: readonly ConversationPart[],
  options?: Parameters<typeof formatHandoffInSteps>[1]
) => finishWork(formatHandoffInSteps(parts, options, false))

/** Serialize in pieces so counting a clipped JSON result holds only its kept prefix. */
function* jsonPieces(value: JsonValue): Generator<string> {
  if (typeof value === 'string') {
    yield '"'
    for (let start = 0; start < value.length; ) {
      let end = Math.min(start + 4096, value.length)
      const lead = value.charCodeAt(end - 1)
      const trail = value.charCodeAt(end)
      if (
        lead >= 0xd800 &&
        lead <= 0xdbff &&
        trail >= 0xdc00 &&
        trail <= 0xdfff
      )
        end++
      yield JSON.stringify(value.slice(start, end)).slice(1, -1)
      start = end
    }
    yield '"'
  } else if (Array.isArray(value)) {
    yield '['
    for (const [index, item] of value.entries()) {
      if (index > 0) yield ','
      yield* jsonPieces(item)
    }
    yield ']'
  } else if (value !== null && typeof value === 'object') {
    yield '{'
    let first = true
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      if (!first) yield ','
      first = false
      yield* jsonPieces(key)
      yield ':'
      yield* jsonPieces(value[key]!)
    }
    yield '}'
  } else yield JSON.stringify(value)
}

type Clipped = { text: string; omitted: number }

function* clipText(
  text: string,
  limit: number,
  cooperative: boolean
): Generator<void, Clipped> {
  if (text.length <= limit) return { text, omitted: 0 }
  let count = text.length
  let end = Math.max(0, Math.floor(limit))
  for (let at = 0; at < text.length; ) {
    const through = Math.min(at + 4096, text.length)
    for (; at < through; at++) {
      const lead = text.charCodeAt(at)
      if (lead < 0xd800 || lead > 0xdbff) continue
      const trail = text.charCodeAt(at + 1)
      if (!(trail >= 0xdc00 && trail <= 0xdfff)) continue
      count--
      if (at < end) end++
      at++
    }
    if (cooperative && at < text.length) yield
  }
  if (count <= limit) return { text, omitted: 0 }
  // Copy the prefix so a small handoff cannot retain a large source string.
  return {
    text: Array.from(text.slice(0, end)).join(''),
    omitted: count - Math.max(0, Math.floor(limit))
  }
}

const marked = ({ text, omitted }: Clipped, alreadyOmitted = 0): string => {
  const count = omitted + alreadyOmitted
  return count === 0
    ? text
    : `${text}… [${count.toLocaleString('en-US')} characters truncated]`
}

export function* clipToolInSteps(
  value: JsonValue,
  limit: number,
  cooperative = true
): Generator<void, Clipped> {
  if (typeof value === 'string')
    return yield* clipText(value, limit, cooperative)
  if (limit === Infinity && !cooperative)
    return { text: JSON.stringify(value), omitted: 0 }
  const kept: string[] = []
  let remaining = limit
  let omitted = 0
  for (const piece of jsonPieces(value)) {
    if (cooperative) yield
    const clip = yield* clipText(piece, remaining, cooperative)
    if (clip.text.length > 0) {
      kept.push(clip.text)
      if (clip.omitted > 0) remaining = 0
      else if (remaining !== Infinity)
        for (const _char of clip.text) remaining--
    }
    omitted += clip.omitted
  }
  return { text: kept.join(''), omitted }
}
