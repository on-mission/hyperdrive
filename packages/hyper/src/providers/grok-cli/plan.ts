import { z } from 'zod'
import { type JsonValue, jsonValueSchema } from '../../events/json.js'
import { PlanId } from '../../events/plan-id.js'
import type { PlanStep, SessionEventInput } from '../../events/schema.js'
import { unreachable } from '../../failure.js'
import type { GrokJsonObject } from './frames.js'

type PlanEvent = Extract<SessionEventInput, { type: 'plan' }>
type PlanSnapshot = Extract<PlanEvent, { state: 'snapshot' }>
type PlanCleared = Extract<PlanEvent, { state: 'cleared' }>
type PlanStepStatus = PlanStep['status']

export type GrokPlanSnapshot = Pick<
  PlanSnapshot,
  'planId' | 'state' | 'text' | 'steps'
>

export type GrokPlanCleared = Pick<PlanCleared, 'planId' | 'state'>

/** What one ACP plan update says: a new snapshot, or a plan removed. */
export type GrokPlanUpdate = GrokPlanSnapshot | GrokPlanCleared

/**
 * A read plan update, with how many of its entries could not be read.
 * A `cancelled` entry is dropped on purpose and is not counted.
 */
export type GrokPlanRead = { plan: GrokPlanUpdate; dropped: number }

/** Todo steps, with how many todos could not be read. */
export type GrokTodosRead = { steps: PlanStep[]; dropped: number }

/** The ACP `sessionUpdate` kinds that carry a plan. */
export type GrokPlanKind = 'plan' | 'plan_removed' | 'plan_update'

const isRecord = (value: JsonValue | undefined): value is GrokJsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Every shared step status, by itself. ACP's `cancelled` is not one, so a
 * cancelled entry fails to parse and is dropped, as is any other status.
 */
const stepStatuses = {
  pending: 'pending',
  in_progress: 'in_progress',
  completed: 'completed'
} as const satisfies { [Status in PlanStepStatus]: Status }

const prioritySchema = z.enum(['high', 'medium', 'low'])

/** One ACP plan entry or `todo_write` todo. */
const grokPlanEntrySchema = z
  .object({
    content: z.string(),
    status: z.enum(stepStatuses),
    priority: prioritySchema.optional()
  })
  .passthrough()

/**
 * A vendor plan id. An empty string is no id, and so is anything that
 * is not a string. The minted id then carries no vendor part.
 */
const vendorPlanIdSchema = z.string().min(1).optional().catch(undefined)

const entriesSchema = z.array(jsonValueSchema)

const planSchema = z.object({
  planId: vendorPlanIdSchema,
  entries: entriesSchema
})

const planRemovedSchema = z.object({
  planId: z.string().min(1)
})

const planUpdateSchema = z.object({
  plan: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('items'),
      planId: vendorPlanIdSchema,
      entries: entriesSchema
    }),
    z.object({
      type: z.literal('markdown'),
      planId: vendorPlanIdSchema,
      content: z.string()
    })
  ])
})

/** ACP's `cancelled` entry: not a shared status, dropped on purpose. */
const cancelledEntry = (entry: JsonValue): boolean =>
  isRecord(entry) && entry['status'] === 'cancelled'

const stepsOf = (entries: readonly JsonValue[]): GrokTodosRead => {
  const read = entries.map(entry => ({
    entry,
    parsed: grokPlanEntrySchema.safeParse(entry)
  }))
  const steps = read.flatMap(({ parsed }) => {
    if (!parsed.success) return []
    return [
      {
        text: parsed.data.content,
        status: parsed.data.status,
        ...(parsed.data.priority === undefined
          ? {}
          : { priority: parsed.data.priority })
      }
    ]
  })
  const dropped = read.filter(
    ({ entry, parsed }) => !parsed.success && !cancelledEntry(entry)
  ).length
  return { steps, dropped }
}

const todoArray = (value: JsonValue | undefined): JsonValue[] | null => {
  if (!Array.isArray(value)) return null
  return value
}

const snapshot = (
  planId: string,
  steps: PlanStep[] | undefined,
  text: string | undefined
): GrokPlanSnapshot => ({
  planId,
  state: 'snapshot',
  ...(text === undefined ? {} : { text }),
  ...(steps === undefined ? {} : { steps })
})

const itemsRead = (
  planId: string,
  entries: readonly JsonValue[]
): GrokPlanRead => {
  const read = stepsOf(entries)
  return {
    plan: snapshot(planId, read.steps, undefined),
    dropped: read.dropped
  }
}

export const GrokPlan = {
  /** ACP `plan` / `plan_update` / `plan_removed`. Unreadable updates return null. */
  fromUpdate: (
    kind: GrokPlanKind,
    update: GrokJsonObject,
    sessionId: string,
    helperId: string | null
  ): GrokPlanRead | null => {
    switch (kind) {
      case 'plan_removed': {
        const parsed = planRemovedSchema.safeParse(update)
        if (!parsed.success) return null
        return {
          plan: {
            planId: PlanId.acp(sessionId, helperId, parsed.data.planId),
            state: 'cleared'
          },
          dropped: 0
        }
      }
      case 'plan': {
        const parsed = planSchema.safeParse(update)
        if (!parsed.success) return null
        return itemsRead(
          PlanId.acp(sessionId, helperId, parsed.data.planId),
          parsed.data.entries
        )
      }
      case 'plan_update': {
        const parsed = planUpdateSchema.safeParse(update)
        if (!parsed.success) return null
        const plan = parsed.data.plan
        switch (plan.type) {
          case 'items':
            return itemsRead(
              PlanId.acp(sessionId, helperId, plan.planId),
              plan.entries
            )
          case 'markdown':
            return {
              plan: snapshot(
                plan.planId === undefined
                  ? PlanId.prose(sessionId, helperId)
                  : PlanId.acp(sessionId, helperId, plan.planId),
                undefined,
                plan.content
              ),
              dropped: 0
            }
          default:
            return unreachable(plan)
        }
      }
      default:
        return unreachable(kind)
    }
  },

  /** `todo_write` rawInput / rawOutput todos. Output wins when both are present. */
  fromTodos: (
    update: GrokJsonObject,
    name: string | null
  ): GrokTodosRead | null => {
    const rawInput = isRecord(update['rawInput']) ? update['rawInput'] : null
    const rawOutput = isRecord(update['rawOutput']) ? update['rawOutput'] : null
    const updated =
      rawOutput !== null && isRecord(rawOutput['TodosUpdated'])
        ? rawOutput['TodosUpdated']
        : null
    const fromOutput = updated === null ? null : todoArray(updated['todos'])
    const fromInput = rawInput === null ? null : todoArray(rawInput['todos'])
    const todos = fromOutput ?? fromInput
    const todoTool =
      name === 'todo_write' ||
      rawOutput?.['type'] === 'Todo' ||
      fromInput !== null
    if (!todoTool || todos === null) return null
    return stepsOf(todos)
  }
}
