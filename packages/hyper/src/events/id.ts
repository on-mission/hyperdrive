import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { HyperFailure } from '../failure.js'

export const identifierSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u)

const checkedIdentifierSchema = identifierSchema.brand<'Identifier'>()

/** A string that passed `identifierSchema`. */
export type Identifier = z.infer<typeof checkedIdentifierSchema>

/** A Hyper session id. Branded so it cannot be mixed up with a vendor id. */
export const sessionIdSchema = identifierSchema.brand<'SessionId'>()

export type SessionId = z.infer<typeof sessionIdSchema>

const clock = { last: 0 }

/**
 * A time-ordered id. Within one process every id sorts after the ids made
 * before it: the time part never repeats or goes back, even when the wall
 * clock does. Ids from different processes are not ordered against each
 * other; a session log's line order is what orders its entries.
 */
export const createId = (): string => {
  clock.last = Math.max(Date.now(), clock.last + 1)
  const time = clock.last.toString().padStart(15, '0')
  return `${time}-${randomBytes(8).toString('hex')}`
}

export const assertIdentifier: (
  value: string,
  message: string
) => asserts value is Identifier = (value, message) => {
  if (!checkedIdentifierSchema.safeParse(value).success) {
    throw new HyperFailure('invalid-request', message)
  }
}

/** Reads a session id handed to a provider, as a branded `SessionId`. */
export const parseSessionId = (value: string): SessionId => {
  const parsed = sessionIdSchema.safeParse(value)
  if (!parsed.success) {
    throw new HyperFailure('invalid-request', 'The session id is not valid.')
  }
  return parsed.data
}
