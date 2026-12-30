import { shake } from 'radash'
import { unreachable } from '../failure.js'
import type {
  SessionEventInput,
  ToolBody,
  TurnPlacement,
  UnlocatedContent
} from './schema.js'

type ToolCompleted = Extract<SessionEventInput, { type: 'tool.completed' }>
type UnlocatedToolCompleted = Extract<
  UnlocatedContent,
  { type: 'tool.completed' }
>

/**
 * Every body key, each with its own value type or undefined. Annotating
 * the merge with it makes a body added to the schema a compile error
 * here until it is merged.
 */
type MergedBody = { [Key in keyof ToolBody]-?: ToolBody[Key] | undefined }

/**
 * Every tool body `next` carries, and each one it omits taken from
 * `previous`. A body never sent is left out, not set to undefined.
 */
export const toolBody = (next: ToolBody, previous: ToolBody = {}): ToolBody => {
  const merged: MergedBody = {
    durationMs: next.durationMs ?? previous.durationMs,
    changes: next.changes ?? previous.changes,
    hits: next.hits ?? previous.hits,
    images: next.images ?? previous.images,
    resources: next.resources ?? previous.resources,
    structured: next.structured ?? previous.structured,
    resultMeta: next.resultMeta ?? previous.resultMeta,
    page: next.page ?? previous.page
  }
  return shake(merged)
}

/**
 * What a mapper passes: the completion's fields with `status` and
 * `exitCode` flat, because mappers hold the status as a `ToolStatus`.
 * The envelope and bodies come from the schema; the turn is the
 * caller's placement.
 */
export type ToolCompletedFields = Omit<
  ToolCompleted,
  'type' | 'exitCode' | 'turnId'
> &
  Pick<Extract<ToolCompleted, { status: 'completed' }>, 'exitCode'>

export type ToolCompletedInput = ToolCompletedFields & { turnId?: string }

/**
 * A `tool.completed` not yet placed in a turn. `exitCode` is omitted when
 * the status is `stopped`, including when the caller still has a code.
 * It carries `subject` only when the caller passes one; the session write
 * path keeps a call's subject on its first written event alone.
 */
export const toolCompletedEvent = (
  input: ToolCompletedInput
): ToolCompleted => {
  const fields = {
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    output: input.output,
    ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
    ...(input.helperId === undefined ? {} : { helperId: input.helperId }),
    ...(input.subject === undefined ? {} : { subject: input.subject }),
    ...toolBody(input)
  }
  switch (input.status) {
    case 'stopped':
      return { type: 'tool.completed', ...fields, status: 'stopped' }
    case 'completed':
      return {
        type: 'tool.completed',
        ...fields,
        status: 'completed',
        ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode })
      }
    case 'failed':
      return {
        type: 'tool.completed',
        ...fields,
        status: 'failed',
        ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode })
      }
    default:
      return unreachable(input.status)
  }
}

/** A completion mapped before its turn is known. */
export const unlocatedToolCompleted = (
  input: ToolCompletedFields
): UnlocatedToolCompleted => {
  const { turnId: _turnId, ...event } = toolCompletedEvent(input)
  return event
}

/**
 * A `tool.completed` where the caller's placement puts it: in its turn
 * when the turn is known, unplaced otherwise. Exported for providers
 * adopting the content-in-a-turn rule; the manager does not require it.
 */
export const placedToolCompleted = (
  input: ToolCompletedFields & TurnPlacement
): ToolCompleted | UnlocatedToolCompleted =>
  input.turnId === undefined
    ? unlocatedToolCompleted(input)
    : toolCompletedEvent(input)
