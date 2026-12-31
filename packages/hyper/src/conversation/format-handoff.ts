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
  firstTurns: 5,
  middleTurns: 15,
  lastTurns: 40
}

const noLimits: Readonly<Record<keyof HandoffLimits, number>> = {
  messageChars: Infinity,
  answerChars: Infinity,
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
  const clip = (value: string, limit: number) => {
    if (value.length <= limit) return value
    const chars: string[] = []
    for (const char of value) {
      chars.push(char)
      if (chars.length > limit) break
    }
    if (chars.length <= limit) return value
    if (limit < 2) return limit === 1 ? '…' : ''
    return `${chars.slice(0, limit - 2).join('')} …`
  }
  const messageText = (message: HandoffText) => {
    const text = clip(message.text, messageChars)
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
        lines.push(`${first ? part.id : '  '} user: ${messageText(message)}`)
        first = false
      }
      if (part.final !== null)
        lines.push(
          `${first ? part.id : '  '} agent: ${clip(part.final.text, answerChars)}`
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
          if (item.kind === 'message') lines.push(`user: ${messageText(item)}`)
        }
    }
  }
  flush()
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
