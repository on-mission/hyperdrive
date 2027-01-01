import { z } from 'zod'
import { processOwnerSchema } from '../platform/index.js'
import { settingsSchema, settingValueSchema } from '../providers/catalogue.js'
import { identifierSchema } from './id.js'
import {
  harnessOptionsSchema,
  jsonObjectSchema,
  jsonValueSchema
} from './json.js'
import { conversationCursorSchema } from './sequence.js'

export type { HarnessOptions } from './json.js'
export { harnessOptionsSchema } from './json.js'

import { namedModelSchema } from './model-name.js'
import { imageInputSchema } from './outgoing-text.js'
import {
  forkOriginSchema,
  goalSchema,
  instantSchema,
  messageRoleSchema
} from './schema.js'
import { TurnId } from './turn-id.js'

export const mcpServerSchema = z.object({
  name: identifierSchema,
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()).nullable()
})

/**
 * An MCP server to give the harness.
 *
 * @useDeclaredType
 */
export type McpServer = z.infer<typeof mcpServerSchema>

export const vendorHelperChoiceSchema = z.enum(['leave', 'off'])
export const vendorQuestionChoiceSchema = z.enum(['leave', 'off'])

export const vendorToolsSchema = z.strictObject({
  helpers: vendorHelperChoiceSchema.default('leave'),
  questions: vendorQuestionChoiceSchema.default('leave'),
  // Ask the harness to turn off its memory; ordinary file tools and instruction files stay.
  memory: z.enum(['leave', 'off']).optional()
})
/**
 * Which of the harness's own tools to leave on.
 *
 * @useDeclaredType
 */
export type VendorTools = z.input<typeof vendorToolsSchema>

export const sessionStateNameSchema = z.enum([
  'idle',
  'working',
  'waiting',
  'failed'
])

export const sessionViewSchema = z.object({
  catchingUp: z.literal(true).optional(),
  sessionId: identifierSchema,
  lastEntryId: identifierSchema.nullable().optional(),
  forkedFrom: forkOriginSchema.optional(),
  folder: z.string().min(1),
  appendSystemPrompt: z.string().nullable(),
  mcpServers: z.array(mcpServerSchema),
  hostTools: z.array(z.string()).default([]),
  vendorTools: vendorToolsSchema.prefault({}),
  activeTurnId: z.string().min(1).nullable(),
  pendingQuestionId: z.string().min(1).nullable(),
  openApprovalIds: z.array(z.string().min(1)).default([]),
  /** Open approvals the harness does not wait on (`blocking: false`). */
  openNonBlockingApprovalIds: z.array(z.string().min(1)).default([]),
  queueHold: z.enum(['stopped', 'opened']).nullable().default(null),
  state: sessionStateNameSchema,
  since: instantSchema,
  provider: identifierSchema,
  model: z.string().min(1),
  settings: settingsSchema,
  harnessOptions: harnessOptionsSchema.optional(),
  vendorSessionId: z.string().min(1).nullable(),
  pastVendorSessionIds: z.array(z.string().min(1)).default([]),
  process: processOwnerSchema({}).nullable(),
  providerState: jsonValueSchema.nullable(),
  modelName: namedModelSchema,
  /**
   * The goal the harness last reported for this conversation, null when it
   * reported none or cleared it. Absent for a provider that reports no goal
   * state (`support.goals` false, or its `state` false).
   */
  goal: goalSchema.nullable().optional(),
  /**
   * Why the session's agent can't be driven now, and what the consumer may do
   * about it (`restart-agent`: call restartAgent); null when it can.
   */
  failure: z
    .object({
      code: z.string(),
      message: z.string(),
      options: z.array(z.literal('restart-agent'))
    })
    .nullable()
})

/**
 * A session's current state.
 *
 * @useDeclaredType
 */
export type SessionView = z.infer<typeof sessionViewSchema>

export const unreadableSessionSchema = z.object({
  sessionId: identifierSchema,
  state: z.literal('failed'),
  failure: z.object({
    code: z.literal('store-migration-failed'),
    message: z.string(),
    options: z.tuple([])
  })
})

type UnreadableSessionFields = z.infer<typeof unreadableSessionSchema>

/** A session whose store could not be opened. */
export type UnreadableSession = UnreadableSessionFields & {
  [K in Exclude<keyof SessionView, keyof UnreadableSessionFields>]?: never
}

/** The saved session's view, or its identity and failure when its store cannot be opened. */
export type SessionListEntry = SessionView | UnreadableSession

export const isAsyncQuestionId = (questionId: string | null): boolean =>
  questionId !== null && questionId.startsWith('async:')

const startSessionFields = {
  sessionId: identifierSchema.optional(),
  provider: identifierSchema,
  folder: z.string().min(1),
  model: z.string().min(1),
  settings: settingsSchema.optional(),
  harnessOptions: harnessOptionsSchema.optional(),
  appendSystemPrompt: z.string().optional(),
  mcpServers: z.array(mcpServerSchema).readonly().optional(),
  hostTools: z.array(z.string()).readonly().optional(),
  vendorTools: vendorToolsSchema.partial().optional(),
  role: messageRoleSchema.optional(),
  metadata: jsonObjectSchema.optional(),
  commandId: identifierSchema.optional(),
  /** The first message; empty starts the session with none. */
  prompt: z.string(),
  images: z.array(imageInputSchema).readonly().optional()
}

/** What starting a session takes. The served endpoint's request is this. */
export const startSessionInputSchema = z.object(startSessionFields)

/**
 * A setting given as `null` is not carried over from the stored selection:
 * it is left unset, or takes its default where the option sends one.
 */
export const changeSelectionInputSchema = z.object({
  harnessOptions: harnessOptionsSchema.optional(),
  sessionId: identifierSchema,
  model: z.string().min(1),
  settings: z
    .record(z.string().min(1), settingValueSchema.nullable())
    .optional()
})

/**
 * What `changeSelection()` takes.
 *
 * @useDeclaredType
 */
export type ChangeSelectionInput = z.infer<typeof changeSelectionInputSchema>

/**
 * What forking a session takes: through a finished turn, or its latest
 * state when `throughTurn` is left out.
 */
export const forkSessionInputSchema = z.object({
  sessionId: identifierSchema,
  throughTurn: TurnId.schema.optional(),
  ephemeral: z.boolean().optional(),
  /** Defaults to true. False starts the child log at the fork marker. */
  copyHistory: z.boolean().optional()
})

/**
 * What `forkSession()` takes.
 *
 * @useDeclaredType
 */
export type ForkSessionInput = z.infer<typeof forkSessionInputSchema>

/** The forked session, and whether its vendor keeps it only for now. */
export const forkSessionResultSchema = z.object({
  sessionId: identifierSchema,
  ephemeral: z.boolean()
})

/**
 * The forked session.
 *
 * @useDeclaredType
 */
export type ForkSessionResult = z.infer<typeof forkSessionResultSchema>

export const deleteSessionInputSchema = z.object({
  sessionId: identifierSchema
})

/**
 * What `deleteSession()` takes.
 *
 * @useDeclaredType
 */
export type DeleteSessionInput = z.infer<typeof deleteSessionInputSchema>
/**
 * What `startSession()` takes.
 *
 * @useDeclaredType
 */
export type StartSessionInput = z.infer<typeof startSessionInputSchema>

/** Checks the start fields that arrive without types, such as over the wire. */
export const startFields = (
  input: z.input<typeof startSessionInputSchema>
): StartSessionInput => {
  const { harnessOptions, metadata, ...rest } = input
  return {
    ...rest,
    ...(metadata === undefined
      ? {}
      : { metadata: jsonObjectSchema.parse(metadata) }),
    ...(harnessOptions === undefined
      ? {}
      : { harnessOptions: harnessOptionsSchema.parse(harnessOptions) })
  }
}

/** Why a subscriber stopped receiving entries, and the last one it got. */
export const subscriberDropSchema = z.object({
  reason: z.enum([
    'listener-failed',
    'protocol',
    'closed',
    'epoch-changed',
    'sequence-capacity'
  ]),
  lastEventId: identifierSchema.nullable(),
  lastCursor: conversationCursorSchema.nullable().exactOptional()
})

export type SubscriberDrop = z.infer<typeof subscriberDropSchema>
