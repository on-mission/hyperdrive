import { z } from 'zod'
import { type JsonValue, jsonValueSchema } from '../../events/json.js'
import type { PlanStep } from '../../events/schema.js'

const stepStatus = z.enum(['pending', 'in_progress', 'completed'])

const todoSchema = z.object({
  content: z.string(),
  status: stepStatus,
  activeForm: z.string().optional().catch(undefined)
})

const todosSchema = z.object({
  newTodos: z.array(jsonValueSchema)
})

const proseSchema = z.object({
  plan: z.string().nullable()
})

const stepOf = (value: JsonValue): PlanStep | undefined => {
  const parsed = todoSchema.safeParse(value)
  if (!parsed.success) return undefined
  const active = parsed.data.activeForm
  return {
    text: parsed.data.content,
    status: parsed.data.status,
    ...(active === undefined ? {} : { active })
  }
}

/**
 * `newTodos` that is not an array yields no event. An array is kept,
 * including an empty one. A row that does not parse is skipped.
 */
export const todosSnapshot = (body: JsonValue): PlanStep[] | undefined => {
  const parsed = todosSchema.safeParse(body)
  if (!parsed.success) return undefined
  return parsed.data.newTodos.flatMap(row => {
    const step = stepOf(row)
    return step === undefined ? [] : [step]
  })
}

/** Null or a missing plan yields no event. */
export const proseSnapshot = (body: JsonValue): string | undefined => {
  const parsed = proseSchema.safeParse(body)
  if (!parsed.success || parsed.data.plan === null) return undefined
  return parsed.data.plan
}

/** An ExitPlanMode body without a `plan` field. A null plan is not this. */
export const proseRejected = (body: JsonValue): boolean =>
  !proseSchema.safeParse(body).success
