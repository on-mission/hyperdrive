export const sequenceProjectionVersion = 3

import { z } from 'zod'
import { TurnId } from './turn-id.js'

/** Positions use a 24-bit slot for the outputs released by each saved row. */
export const sequenceStride = 2 ** 24

export const entrySequence = (
  row: number,
  index: number
): number | undefined => {
  const position = row * sequenceStride + index
  return index < sequenceStride && Number.isSafeInteger(position)
    ? position
    : undefined
}

export const rowEndSequence = (row: number): number | undefined =>
  row === 0 ? 0 : entrySequence(row, sequenceStride - 1)

export const sequenceNumberSchema = z.number().int().nonnegative()
export const conversationCursorSchema = z.object({
  epoch: z.string().min(1),
  seq: sequenceNumberSchema
})
/**
 * A position in a session's history. `epoch` is opaque: compare it for
 * equality only.
 *
 * @useDeclaredType
 */
export type ConversationCursor = z.infer<typeof conversationCursorSchema>

export const sequencePositionSchema = z.object({
  epoch: z.string().min(1),
  through: sequenceNumberSchema,
  reset: z.literal(true).exactOptional()
})
/**
 * How far a read or subscription has come. `reset: true`: the requested
 * position is no longer known.
 *
 * @useDeclaredType
 */
export type SequencePosition = z.infer<typeof sequencePositionSchema>

export const activeFromSchema = z.union([
  z.literal('unknown'),
  z.object({
    entryId: z.string().min(1),
    seq: sequenceNumberSchema,
    turn: TurnId.schema.exactOptional(),
    evidence: z.object({
      type: z.literal('compaction'),
      entryId: z.string().min(1)
    })
  })
])
/**
 * Where the active conversation begins: what the harness still has in
 * context, from the turn it last compacted in. `entryId` is the message that
 * turn answers, or its `turn.started`. Every entry from there on has a higher
 * `seq` than this one, so it is a cursor for `after` and `before`. `turn` is
 * absent when the session has turns from before this was kept. `evidence`
 * names the `compaction.finished` that says so. `unknown`: no compaction the
 * harness confirmed is known, and the whole conversation may be active.
 *
 * @useDeclaredType
 */
export type ActiveFrom = z.infer<typeof activeFromSchema>

/** Call it to end the subscription. */
export type SubscriptionStop = (() => void) & Partial<SequencePosition>
