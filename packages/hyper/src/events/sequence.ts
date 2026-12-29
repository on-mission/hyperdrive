export const sequenceProjectionVersion = 3

import { z } from 'zod'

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

/** Call it to end the subscription. */
export type SubscriptionStop = (() => void) & Partial<SequencePosition>
