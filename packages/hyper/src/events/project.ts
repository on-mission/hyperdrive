import { unreachable } from '../failure.js'
import { PlanId, type PlanRole } from './plan-id.js'
import type { EnvelopeKey, EventEntry, OmitEach } from './schema.js'
import { toolBody } from './tool.js'

type PlanEvent = Extract<EventEntry, { type: 'plan' }>
type PlanSnapshot = Extract<PlanEvent, { state: 'snapshot' }>
type ToolCompleted = Extract<EventEntry, { type: 'tool.completed' }>

/**
 * The last snapshot for a plan id, plus the superseded bit. The bit is
 * not an event field. `cleared` keeps the snapshot and sets the bit. A
 * snapshot replaces the object and clears the bit.
 */
export type StoredPlan = {
  planId: string
  sessionId: string
  role: PlanRole
} & (
  | { snapshot: PlanSnapshot; superseded: boolean }
  | { snapshot: null; superseded: true }
)

/**
 * One tool call after every completion for that id has been merged: the
 * `tool.completed` arms without the envelope, so a stopped tool has no
 * `exitCode`.
 */
export type StoredTool = OmitEach<
  ToolCompleted,
  EnvelopeKey | 'type' | 'toolCallId'
>

/**
 * One session's plans and tools. Plans are keyed by `planId`, tools by
 * `toolCallId`.
 */
export type Projection = {
  sessionId: string
  plans: ReadonlyMap<string, StoredPlan>
  tools: ReadonlyMap<string, StoredTool>
}

/** The projection of a session with no entries. */
export const emptyProjection = (session: {
  sessionId: string
}): Projection => ({
  sessionId: session.sessionId,
  plans: new Map(),
  tools: new Map()
})

const projectPlan = (projection: Projection, entry: PlanEvent): Projection => {
  const role = PlanId.role(entry.planId)
  const previous = projection.plans.get(entry.planId)
  const plans = new Map(projection.plans)
  if (entry.state === 'cleared') {
    plans.set(entry.planId, {
      planId: entry.planId,
      sessionId: entry.sessionId,
      role: previous?.role ?? role,
      snapshot: previous?.snapshot ?? null,
      superseded: true
    })
    return { ...projection, plans }
  }
  for (const [otherId, other] of projection.plans) {
    if (otherId === entry.planId) continue
    if (other.role !== role || other.superseded) continue
    plans.set(otherId, { ...other, superseded: true })
  }
  plans.set(entry.planId, {
    planId: entry.planId,
    sessionId: entry.sessionId,
    role,
    snapshot: entry,
    superseded: false
  })
  return { ...projection, plans }
}

const previousExitCode = (
  previous: StoredTool | undefined
): number | undefined =>
  previous === undefined || previous.status === 'stopped'
    ? undefined
    : previous.exitCode

/**
 * The merged completion. A stop drops any stored code; a finish or
 * failure keeps its own code, else the stored one.
 */
const storeTool = (
  entry: ToolCompleted,
  previous: StoredTool | undefined
): StoredTool => {
  const body = toolBody(entry, previous)
  switch (entry.status) {
    case 'stopped':
      return { output: entry.output, status: 'stopped', ...body }
    case 'completed':
    case 'failed': {
      const exitCode = entry.exitCode ?? previousExitCode(previous)
      return {
        output: entry.output,
        status: entry.status,
        ...body,
        ...(exitCode === undefined ? {} : { exitCode })
      }
    }
    default:
      return unreachable(entry)
  }
}

const projectTool = (
  projection: Projection,
  entry: ToolCompleted
): Projection => {
  const tools = new Map(projection.tools)
  tools.set(
    entry.toolCallId,
    storeTool(entry, projection.tools.get(entry.toolCallId))
  )
  return { ...projection, tools }
}

/**
 * Folds one session event into the plan and tool projection. An event
 * from another session is not this projection's and leaves it unchanged.
 */
export const applyProjection = (
  projection: Projection,
  entry: EventEntry
): Projection => {
  if (entry.sessionId !== projection.sessionId) return projection
  switch (entry.type) {
    case 'plan':
      return projectPlan(projection, entry)
    case 'tool.completed':
      return projectTool(projection, entry)
    case 'session.started':
    case 'session.forked':
    case 'session.compacted':
    case 'session.restored':
    case 'session.rebound':
    case 'session.switched':
    case 'session.handoff':
    case 'session.selection':
    case 'session.state':
    case 'turn.started':
    case 'turn.confirmed':
    case 'turn.completed':
    case 'message.user':
    case 'message.queued':
    case 'message.resolved':
    case 'text.delta':
    case 'text.completed':
    case 'reasoning.delta':
    case 'reasoning.completed':
    case 'tool.started':
    case 'tool.output':
    case 'helper.started':
    case 'helper.completed':
    case 'question':
    case 'question.answered':
    case 'approval.requested':
    case 'approval.resolved':
    case 'error':
    case 'notice':
    case 'compaction.started':
    case 'compaction.finished':
    case 'diagnostic.unmapped':
    case 'usage':
    case 'turn.diff':
    case 'goal.updated':
    case 'goal.cleared':
    case 'limits':
    case 'work.changed':
    case 'work.ended':
      return projection
    default:
      return unreachable(entry)
  }
}
