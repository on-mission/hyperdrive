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
  messages: z.number().int().nonnegative(),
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
type RangePoint = Counts & RangeContext
const pointSchema = countsSchema.extend({
  used: z.number().nonnegative().nullable(),
  compactions: z.number().int().nonnegative()
})
export const rangeHeadSchema = z.object({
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
}
type TextItem = {
  id: string
  at: number
  characters: number
} & (
  | {
      kind: 'message' | 'answer'
      turn: TurnId | null
      late: boolean
      messageId?: string
    }
  | { kind: 'compaction'; turns: readonly TurnId[] }
)
export type RangeFacts = {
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
  if (
    item.kind !== 'answer' &&
    (item.kind !== 'message' || item.messageKind === 'system')
  )
    return undefined
  return {
    id: item.id,
    kind: item.kind,
    at: position,
    characters: item.text.length,
    turn: item.turnId,
    late,
    ...(messageId === undefined ? {} : { messageId })
  }
}

const zero: RangePoint = {
  turns: 0,
  messages: 0,
  characters: 0,
  used: null,
  compactions: 0
}

/**
 * A summary sits at its collapsed turns, even when its entry was saved
 * later. Late and turnless messages are split by saved position, as in
 * the turn-range stat used for summarizeRange.
 */
export const rangeBoundaries = async (
  facts: RangeFacts,
  messages: ReadonlyMap<string, TurnId>
) => {
  const slice = timeSlice()
  const cutTurns = new Set(facts.hidden)
  const visible = facts.turns.filter(turn => !cutTurns.has(turn.id))
  const atById = new Map(facts.turns.map(turn => [turn.id, turn.start]))
  const texts = new Map<number, { messages: number; characters: number }>()
  const floating: TextItem[] = []
  for (const text of facts.texts) {
    const turn =
      text.kind === 'compaction'
        ? text.turns[0]
        : text.late || text.turn === null || cutTurns.has(text.turn)
          ? undefined
          : text.turn
    const at = turn === undefined ? undefined : atById.get(turn)
    if (at === undefined) floating.push(text)
    else {
      const count = texts.get(at) ?? { messages: 0, characters: 0 }
      count.messages += text.kind === 'compaction' ? 0 : 1
      count.characters += text.characters
      texts.set(at, count)
    }
    await slice()
  }
  const positions = [...texts.entries()].sort(([a], [b]) => a - b)
  floating.sort((a, b) => a.at - b.at)
  const byTurn = new Map<TurnId, RangePoint>()
  const total = { ...zero }
  let grouped = 0
  let free = 0
  const through = async (position: number) => {
    for (
      let group = positions[grouped];
      group !== undefined && group[0] < position;
      group = positions[++grouped]
    ) {
      const [, count] = group
      total.messages += count.messages
      total.characters += count.characters
      await slice()
    }
    for (
      let item = floating[free];
      item !== undefined && item.at < position;
      item = floating[++free]
    ) {
      total.messages += item.kind === 'compaction' ? 0 : 1
      total.characters += item.characters
      await slice()
    }
  }
  for (const turn of visible) {
    await through(turn.start)
    byTurn.set(turn.id, { ...total, ...turn.context })
    total.turns++
    await slice()
  }
  await through(Infinity)
  const boundaries: RangeBoundary[] = []
  const aliases = new Map(messages)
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
  return { end: { ...total, ...facts.context }, boundaries }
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
    turns: to.turns - from.turns,
    messages: to.messages - from.messages,
    characters: to.characters - from.characters,
    contextUsed: { from: from.used, to: to.used },
    compacted: to.compactions !== from.compactions
  }
}
