import { z } from 'zod'

const turnIdSchema = z
  .string()
  .regex(/^T[1-9]\d*$/)
  .brand<'TurnId'>()

/** A turn's display id. Branded so it is never mixed up with a vendor turn id. */
export type TurnId = z.infer<typeof turnIdSchema>

const toolNumberSchema = z.string().regex(/^[1-9]\d*$/)

const turnRefSchema = z.union([
  turnIdSchema,
  z.templateLiteral([turnIdSchema, '.you']),
  z.templateLiteral([turnIdSchema, '.agent']),
  z.templateLiteral([turnIdSchema, '.tool.', toolNumberSchema])
])

/**
 * A turn, or one part of it: `T2` the turn, `T2.you` the message that
 * started it, `T2.agent` its last main-agent completed text, `T2.tool.1`
 * its first tool.
 */
export type TurnRef = z.infer<typeof turnRefSchema>

/**
 * A turn's display id, `T1`, `T2`, ... in the order its session started
 * them, and the refs to its parts: the one place that mints and checks
 * them. Ids are derived from append order (`TurnIndex.build`); none is
 * stored.
 */
export const TurnId = {
  schema: turnIdSchema,
  refSchema: turnRefSchema,
  /** The id of a session's `n`th turn, counting from 1. */
  nth: (n: number): TurnId => turnIdSchema.parse(`T${n}`),
  you: (id: TurnId): TurnRef => `${id}.you`,
  agent: (id: TurnId): TurnRef => `${id}.agent`,
  /** The turn's `n`th tool, counting from 1. */
  tool: (id: TurnId, n: number): TurnRef =>
    turnRefSchema.parse(`${id}.tool.${n}`)
}
