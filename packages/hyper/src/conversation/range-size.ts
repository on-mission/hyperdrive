import { z } from 'zod'
import { identifierSchema } from '../events/id.js'
import type { TurnId } from '../events/turn-id.js'
import { timeSlice } from '../host/time-slice.js'
import type { IndexedConversationItem } from './turn-index.js'

const boundarySchema = z.object({ messageId: identifierSchema })
export const rangeSizeFields = {
  sessionId: identifierSchema,
  above: boundarySchema.optional(),
  below: boundarySchema.optional()
}
export type RangeSizeInput = z.input<z.ZodObject<typeof rangeSizeFields>>

const countsSchema = z.object({
  turns: z.number().int().nonnegative(),
  userMessages: z.number().int().nonnegative(),
  vendorUserMessages: z.number().int().nonnegative(),
  answers: z.number().int().nonnegative(),
  summaries: z.number().int().nonnegative(),
  assistantTurnsWithText: z.number().int().nonnegative(),
  characters: z.number().int().nonnegative()
})
type Counts = z.infer<typeof countsSchema>
export const rangeSizeResultSchema = z.union([
  z.object({ ready: z.literal(false) }),
  countsSchema.extend({
    ready: z.literal(true),
    contextUsed: z.object({
      from: z.number().nonnegative().nullable(),
      to: z.number().nonnegative().nullable()
    }),
    compacted: z.boolean()
  })
])
export type RangeSizeResult = z.infer<typeof rangeSizeResultSchema>

export type RangeContext = { used: number | null; compactions: number }
export type RangePoint = Counts & RangeContext
const pointSchema = countsSchema.extend({
  used: z.number().nonnegative().nullable(),
  compactions: z.number().int().nonnegative()
})
export const rangeIndexVersion = 4
export const rangeHeadSchema = z.object({
  version: z.literal(rangeIndexVersion),
  generation: identifierSchema,
  epoch: z.string(),
  revision: z.number().int().nonnegative(),
  end: pointSchema
})
export type RangeHead = z.infer<typeof rangeHeadSchema>
export const rangeBoundarySchema = z.object({
  messageId: identifierSchema,
  point: pointSchema
})
export type RangeBoundary = z.infer<typeof rangeBoundarySchema>
export type RangeTurn = {
  id: TurnId
  start: number
  startId: string
  context: RangeContext
  measured: number | null
  helper: boolean
}
type TextItem = {
  id: string
  at: number
  characters: number
} & (
  | {
      kind: 'message' | 'assistantText' | 'questionAnswer'
      turn: TurnId | null
      late: boolean
      messageId?: string
      vendor?: true
      inPrefix?: true
    }
  | { kind: 'compaction'; turns: readonly TurnId[] }
)
export type RangeFacts = {
  prefix?: RangePoint
  turns: RangeTurn[]
  hidden: TurnId[]
  texts: TextItem[]
  context: RangeContext
}

export const measureRangeItem = (
  { item, position, late }: IndexedConversationItem,
  messageId?: string
): TextItem | undefined => {
  if (item.kind === 'compaction')
    return {
      id: item.id,
      kind: item.kind,
      at: position,
      characters: item.summary.length,
      turns: item.collapsedTurnIds
    }
  const common = { id: item.id, at: position, turn: item.turnId, late }
  if (item.kind === 'answer')
    return { ...common, kind: 'assistantText', characters: item.text.length }
  if (
    item.kind === 'decision' &&
    item.submitted !== undefined &&
    'answers' in item.submitted
  )
    return {
      ...common,
      kind: 'questionAnswer',
      characters: item.submitted.text.length
    }
  if (item.kind !== 'message' || item.messageKind === 'system') return undefined
  return {
    ...common,
    kind: 'message',
    characters: item.text.length,
    ...(item.sentBy?.kind === 'vendor' ? { vendor: true } : {}),
    ...(messageId === undefined ? {} : { messageId })
  }
}

const zeroCounts: Counts = {
  turns: 0,
  userMessages: 0,
  vendorUserMessages: 0,
  answers: 0,
  summaries: 0,
  assistantTurnsWithText: 0,
  characters: 0
}
const zero: RangePoint = { ...zeroCounts, used: null, compactions: 0 }

const addText = (count: Counts, text: TextItem): void => {
  count.characters += text.characters
  if (text.kind === 'compaction') count.summaries++
  else if (text.kind === 'questionAnswer') count.answers++
  else if (text.kind === 'message') {
    if (text.vendor) count.vendorUserMessages++
    else count.userMessages++
  }
}

const countDifference = (to: Counts, from: Counts): Counts => ({
  turns: to.turns - from.turns,
  userMessages: to.userMessages - from.userMessages,
  vendorUserMessages: to.vendorUserMessages - from.vendorUserMessages,
  answers: to.answers - from.answers,
  summaries: to.summaries - from.summaries,
  assistantTurnsWithText:
    to.assistantTurnsWithText - from.assistantTurnsWithText,
  characters: to.characters - from.characters
})

/**
 * A summary sits at its collapsed turns, even when its entry was saved
 * later. Late and turnless messages are split by saved position, as in
 * the turn-range stat used for summarizeRange.
 */
export const rangeBoundaries = async (
  facts: RangeFacts,
  waiting: ReadonlySet<number> = new Set()
) => {
  const slice = timeSlice()
  const cutTurns = new Set(facts.hidden)
  const visible = facts.turns.filter(
    turn => !turn.helper && !cutTurns.has(turn.id)
  )
  const atById = new Map(facts.turns.map(turn => [turn.id, turn.start]))
  const placement = (text: TextItem): number | undefined => {
    const turn =
      text.kind === 'compaction'
        ? text.turns[0]
        : text.late || text.turn === null || cutTurns.has(text.turn)
          ? undefined
          : text.turn
    return turn === undefined ? undefined : atById.get(turn)
  }
  const texts = new Map<number, Counts>()
  const turnsWithText = new Set<TurnId>()
  const floating: TextItem[] = []
  for (const text of facts.texts) {
    if (text.kind === 'message' && text.inPrefix) continue
    if (
      text.kind === 'assistantText' &&
      text.characters > 0 &&
      text.turn !== null
    )
      turnsWithText.add(text.turn)
    const at = placement(text)
    if (at === undefined) floating.push(text)
    else {
      const count = texts.get(at) ?? { ...zeroCounts }
      addText(count, text)
      texts.set(at, count)
    }
    await slice()
  }
  const positions = [...texts.entries()].sort(([a], [b]) => a - b)
  floating.sort((a, b) => a.at - b.at)
  const byTurn = new Map<TurnId, RangePoint>()
  const total = { ...(facts.prefix ?? zero) }
  let grouped = 0
  let free = 0
  const through = async (position: number) => {
    for (
      let group = positions[grouped];
      group !== undefined && group[0] < position;
      group = positions[++grouped]
    ) {
      const [, count] = group
      total.userMessages += count.userMessages
      total.vendorUserMessages += count.vendorUserMessages
      total.answers += count.answers
      total.summaries += count.summaries
      total.characters += count.characters
      await slice()
    }
    for (
      let item = floating[free];
      item !== undefined && item.at < position;
      item = floating[++free]
    ) {
      addText(total, item)
      await slice()
    }
  }
  for (const turn of visible) {
    await through(turn.start)
    byTurn.set(turn.id, { ...total, ...turn.context })
    total.turns++
    if (turnsWithText.has(turn.id)) total.assistantTurnsWithText++
    await slice()
  }
  await through(Infinity)
  const boundaries: RangeBoundary[] = []
  const aliases = new Map<string, TurnId>()
  for (const text of facts.texts) {
    if (text.kind === 'message' && text.turn !== null) {
      aliases.set(text.id, text.turn)
      if (text.messageId !== undefined) aliases.set(text.messageId, text.turn)
    }
    await slice()
  }
  for (const [messageId, id] of aliases) {
    const point = byTurn.get(id)
    if (point !== undefined) boundaries.push({ messageId, point })
    await slice()
  }
  // A subsequent append can still change the last turn. Keep its numeric
  // items and any waiting messages; earlier prefixes already have keyed rows.
  const last = visible.at(-1)
  const textsToKeep: TextItem[] = []
  for (const text of facts.texts) {
    if (text.kind === 'message' && text.inPrefix) {
      if (waiting.has(text.at)) textsToKeep.push(text)
    } else if (last === undefined || (placement(text) ?? text.at) >= last.start)
      textsToKeep.push(text)
    else if (
      text.kind === 'message' &&
      text.turn === null &&
      waiting.has(text.at)
    )
      textsToKeep.push({ ...text, inPrefix: true })
    await slice()
  }
  const namedByText = new Set<TurnId>()
  for (const text of textsToKeep) {
    const turn = text.kind === 'compaction' ? text.turns[0] : text.turn
    if (turn != null) namedByText.add(turn)
    await slice()
  }
  const keptTurns: RangeTurn[] = []
  const keptHidden: TurnId[] = []
  for (const turn of facts.turns) {
    const hidden = cutTurns.has(turn.id)
    if (
      (last === undefined || turn.start >= last.start) &&
      (!hidden || namedByText.has(turn.id))
    ) {
      keptTurns.push(turn)
      if (hidden) keptHidden.push(turn.id)
    }
    await slice()
  }
  const suffix: RangeFacts = {
    ...(last === undefined ? {} : { prefix: byTurn.get(last.id) ?? zero }),
    turns: keptTurns,
    texts: textsToKeep,
    hidden: keptHidden,
    context: facts.context
  }
  return { end: { ...total, ...facts.context }, boundaries, suffix }
}

export const sizeBetween = (
  head: RangeHead,
  boundary: RangeBoundary,
  above: boolean
): RangeSizeResult => {
  const from = above ? zero : boundary.point
  const to = above ? boundary.point : head.end
  return {
    ready: true,
    ...countDifference(to, from),
    contextUsed: { from: from.used, to: to.used },
    compacted: to.compactions !== from.compactions
  }
}
