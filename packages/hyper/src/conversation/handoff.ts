import { z } from 'zod'
import { identifierSchema } from '../events/id.js'
import {
  type CommandRequestData,
  handoffBuiltSchema,
  handoffDeliverySchema,
  handoffModeSchema,
  handoffTurnsSchema,
  type LogEntry,
  type StoredSwitchResult,
  switchResultSchema
} from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'
import { failureDataSchema, HyperFailure } from '../failure.js'
import type { ResolvedSelection } from '../providers/catalogue.js'
import { itemSources } from './items.js'

/**
 * `full` hands over every turn, to a binding that saw none; `delta` only
 * the turns an earlier binding on the destination missed.
 */
export type HandoffMode = z.infer<typeof handoffModeSchema>

const resultSchema = z.object({
  text: z.string(),
  /** The last log entry the handoff was written from. */
  throughEventId: identifierSchema,
  ...handoffBuiltSchema.shape,
  estimatedTokens: z.number(),
  summary: z.string().nullable().optional(),
  reason: z.string().optional(),
  failure: failureDataSchema.optional()
})

/** A handoff, and the facts about what it carries. */
export type HandoffResult = z.infer<typeof resultSchema>

/**
 * The facts a built handoff carries, given back on a switch all together
 * or not at all.
 */
export type HandoffBuilt = z.infer<typeof handoffBuiltSchema>

const planSchema = z.object({
  mode: handoffModeSchema,
  fromTurn: TurnId.schema.nullable(),
  toTurn: TurnId.schema.nullable(),
  /** The last log entry the plan was read through. */
  throughEventId: identifierSchema,
  /** The target model's context window in tokens; null when unknown. */
  targetWindow: z.number().nullable()
})

/** What a switch to a provider would hand over, before any text is built. */
export type SwitchPlan = z.infer<typeof planSchema>

/**
 * Whether the switch's handoff reached the new provider. The switch itself
 * is done either way: `pending` means the session is on the new provider
 * and its handoff goes with each new prompt until a turn that carried it
 * completes. `failure` says so in words.
 */
export type HandoffDeliveryState = z.infer<typeof handoffDeliverySchema>

/**
 * A finished switch. `selection` is the checked `ResolvedSelection`, which
 * the schema's stored shape cannot brand.
 */
export type SwitchResult = Omit<StoredSwitchResult, 'selection'> & {
  selection: ResolvedSelection
}

/**
 * What a switch is asked to do. Everything but the ids is what its logged
 * intent records, so a field the log does not keep cannot be added here.
 */
export type SwitchSessionInput = Omit<
  CommandRequestData['switch'],
  'options'
> & {
  sessionId: string
  /**
   * Optional, as on `send`. A repeat with the same id and the same
   * input returns the first result. Without one, the call is not journaled
   * and cannot be retried.
   */
  commandId?: string
}

export { earlierConversationEnd } from './format-handoff.js'

/** Estimated tokens for the published handoff metadata. */
const estimate = (text: string): number => Math.ceil(text.length / 4)

export const rejectRetiredTemplate = (input: object): void => {
  if ('template' in input && input.template !== undefined)
    throw new HyperFailure(
      'invalid-request',
      'The template option was retired; use formatHandoff instead.'
    )
}

// Entries that change what a handoff carries, or whether a switch may
// take it: the turns and their parts, the messages and the queue, the
// bindings and their selection. Anything else (state, usage, notices,
// handover bookkeeping) can land after a handoff was built without
// making it stale.
const relevantTypes: ReadonlySet<string> = new Set<LogEntry['type']>([
  'session.started',
  'session.forked',
  'session.restored',
  'session.rebound',
  'session.switched',
  'session.handoff',
  'session.selection',
  'turn.started',
  'turn.completed',
  'message.queued',
  'message.resolved',
  'tool.started',
  'tool.completed',
  'helper.started',
  'helper.completed',
  ...Object.values(itemSources).flat()
])

export const isConversationEvent = (type: unknown): boolean =>
  typeof type === 'string' && relevantTypes.has(type)

/**
 * The id of the last entry a handoff built from `entries` depends on. A
 * switch whose `throughEventId` is not this is stale.
 */
const through = (entries: readonly LogEntry[]): string | undefined =>
  entries.findLast(entry => isConversationEvent(entry.type))?.id

/** Whether `entry` is new work that a switch must not move elsewhere. */
const isNewWork = (entry: LogEntry): boolean =>
  entry.type === 'message.user' ||
  entry.type === 'message.queued' ||
  entry.type === 'turn.started' ||
  entry.type === 'session.compacted' ||
  entry.type === 'session.restored' ||
  entry.type === 'session.rebound'

/**
 * What a handoff that is out of date is refused with. A caller tells it by
 * the failure's `stale-handoff` refusal, never by these words.
 */
const staleMessage = 'The handoff is stale.'

/**
 * What a switch to the provider the session is already on is refused
 * with. A caller tells it by the failure's `already-on-provider` refusal,
 * never by these words.
 */
const sameProviderMessage =
  'Use changeSelection to change a model on the same provider.'

/**
 * The text a session hands its new provider on a switch, and the facts
 * about it: which turns it covers, carries and cuts. Built from the log
 * alone, so the same log builds the same handoff.
 */
export const Handoff = {
  schema: {
    template: z.unknown(),
    mode: handoffModeSchema,
    turns: handoffTurnsSchema,
    result: resultSchema,
    built: handoffBuiltSchema,
    plan: planSchema,
    switched: switchResultSchema,
    delivery: handoffDeliverySchema
  },
  estimate,
  through,
  isNewWork,
  staleMessage,
  sameProviderMessage
}
