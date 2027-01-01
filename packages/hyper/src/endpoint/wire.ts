import { z } from 'zod'
import { Handoff } from '../conversation/handoff.js'
import { conversationItemSchema } from '../conversation/items.js'
import { summarizeRangeResultSchema } from '../conversation/summarize.js'
import { TurnIndex } from '../conversation/turn-index.js'
import { conversationPartSchema } from '../conversation/turns.js'
import {
  commandListSchema,
  listCommandsInputSchema
} from '../events/commands.js'
import { identifierSchema } from '../events/id.js'
import { jsonObjectSchema, jsonValueSchema } from '../events/json.js'
import { imageInputSchema } from '../events/outgoing-text.js'
import {
  accountLimitsSchema,
  answerResultSchema,
  approvalOutcomeSchema,
  commandTargetSchema,
  compactResultSchema,
  continueTurnResultSchema,
  goalResultSchema,
  instantSchema,
  messageRoleSchema,
  publicEntrySchema,
  questionAnswersSchema,
  releaseQueueResultSchema,
  restoreResultSchema,
  sendRouteSchema,
  stopResultSchema,
  summarizeResultSchema,
  summaryUsageSchema,
  turnCompletedEntrySchema
} from '../events/schema.js'
import {
  activeFromSchema,
  conversationCursorSchema,
  sequenceNumberSchema,
  sequencePositionSchema
} from '../events/sequence.js'
import {
  changeSelectionInputSchema,
  deleteSessionInputSchema,
  forkSessionInputSchema,
  forkSessionResultSchema,
  harnessOptionsSchema,
  sessionViewSchema,
  startSessionInputSchema,
  subscriberDropSchema,
  unreadableSessionSchema
} from '../events/session-types.js'
import {
  callToolInputSchema,
  readResourceInputSchema,
  resourceReadSchema,
  toolCallResultSchema
} from '../events/tool-ui.js'
import { TurnId } from '../events/turn-id.js'
import type { HistoryVersion } from '../events/values.js'
import { hyperFailureFieldsSchema } from '../failure.js'
import { leftAtOpenSchema } from '../host/left-at-open.js'
import { setHostToolsResultSchema } from '../manager/tool-selection.js'
import {
  editWorkInputSchema,
  listWorkResultSchema,
  reorderWorkInputSchema,
  workIdInputSchema,
  workOutputSchema,
  workReplySchema
} from '../manager/work.js'
import { installPlatformSchema } from '../platform/index.js'
import {
  catalogueSchema,
  resolvedSelectionSchema
} from '../providers/catalogue.js'
import { signInLinkSchema } from '../providers/index.js'
import { providerStatusSchema } from '../providers/options.js'
import {
  immediateInstallSchema,
  installEventSchema,
  installMethodSchema,
  installResultSchema,
  resolvedProviderSetupSchema
} from '../providers/setup.js'
import { usageHistorySchema } from '../usage/history.js'
import { hyperVersionsSchema } from '../versions.js'

/**
 * One install stream frame. A run that did not start is a single
 * `immediate` frame. A started run is `start`, then events, then `result`.
 */
export const installFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    runId: z.string().min(1),
    command: z.object({
      platform: installPlatformSchema,
      method: installMethodSchema
    })
  }),
  installEventSchema,
  z.object({ type: z.literal('immediate'), result: immediateInstallSchema }),
  z.object({ type: z.literal('result'), result: installResultSchema })
])

export type InstallFrame = z.infer<typeof installFrameSchema>

export const serveFailureSchema = z.object({
  ok: z.literal(false),
  failure: hyperFailureFieldsSchema
})

export type ServeFailureBody = z.infer<typeof serveFailureSchema>

export const serveSuccessSchema = <Schema extends z.ZodType>(value: Schema) =>
  z.object({
    ok: z.literal(true),
    value
  })

export const streamDropSchema = subscriberDropSchema.extend({
  stream: z.literal('drop')
})

export const historyVersionSchema = z.custom<HistoryVersion>(
  value => typeof value === 'string' && value.length > 0
)

/** A streamed read's last line: every entry before it was sent. */
export const streamPositionSchema = sequencePositionSchema.extend({
  stream: z.literal('position')
})

export const streamEndSchema = z.object({
  stream: z.literal('end'),
  older: z.boolean(),
  newer: z.boolean(),
  ready: z.boolean().exactOptional(),
  /** Absent from a server that predates it. */
  activeFrom: activeFromSchema.exactOptional(),
  historyVersion: historyVersionSchema.exactOptional(),
  epoch: z.string().exactOptional(),
  through: sequenceNumberSchema.exactOptional(),
  reset: z.literal(true).exactOptional()
})

/** A streamed read that failed after its first entry. */
export const streamFailureSchema = z.object({
  stream: z.literal('failure'),
  failure: hyperFailureFieldsSchema
})

const typedEntryWindowSchema = z.object({
  sessionId: identifierSchema,
  before: conversationCursorSchema.optional(),
  entries: z.number().int().positive(),
  raw: z.boolean().optional(),
  types: z.tuple([z.string().min(1)]).rest(z.string().min(1))
})

// The manager decides which of these go together, served as local.
const approvalAnswerFields = {
  sessionId: identifierSchema,
  approvalId: z.string().min(1),
  commandId: identifierSchema.optional(),
  choiceId: z.string().min(1).optional(),
  note: z.string().optional(),
  response: jsonValueSchema.optional()
}

// A separate operation prevents an old parser from stripping copyHistory: false.
export const forkSessionWithoutHistorySchema = forkSessionInputSchema
  .omit({ copyHistory: true })
  .extend({ operation: z.literal('forkSessionWithoutHistory') })

/**
 * Its own operation, because an older server strips a field it doesn't know
 * and would send the choice without the content. It refuses this instead.
 */
export const answerApprovalWithContentSchema = z.object({
  operation: z.literal('answerApprovalWithContent'),
  ...approvalAnswerFields,
  content: jsonObjectSchema
})

/** What a server says of a request it can't read, an unknown operation too. */
export const unreadableRequest = 'The request could not be read.'

export const serveRequestSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('status'),
    provider: identifierSchema
  }),
  z.object({
    operation: z.literal('startSignIn'),
    provider: identifierSchema,
    lane: z.string().min(1).optional(),
    inputs: z.record(z.string(), z.string()).optional()
  }),
  z.object({
    operation: z.literal('submitSignIn'),
    provider: identifierSchema,
    inputs: z.record(z.string(), z.string())
  }),
  z.object({
    operation: z.literal('setup'),
    provider: identifierSchema
  }),
  z.object({
    operation: z.literal('install'),
    provider: identifierSchema
  }),
  z.object({
    operation: z.literal('cancelInstall'),
    provider: identifierSchema,
    runId: identifierSchema
  }),
  z.object({
    operation: z.literal('listCatalogue'),
    provider: identifierSchema,
    refresh: z.boolean().optional()
  }),
  z.object({
    operation: z.literal('usageHistory'),
    timeZone: z.string().min(1),
    since: instantSchema.optional()
  }),
  z.object({
    operation: z.literal('checkForUpdate'),
    provider: identifierSchema
  }),
  z.object({
    operation: z.literal('planLimits'),
    provider: identifierSchema
  }),
  z.object({
    operation: z.literal('listCommands'),
    input: listCommandsInputSchema
  }),
  readResourceInputSchema.extend({
    operation: z.literal('readResource')
  }),
  callToolInputSchema.extend({
    operation: z.literal('callTool')
  }),
  z.object({
    operation: z.literal('listWork'),
    sessionId: identifierSchema
  }),
  workIdInputSchema.extend({ operation: z.literal('cancelWork') }),
  workIdInputSchema.extend({ operation: z.literal('readWorkOutput') }),
  z.object({
    operation: z.literal('cancelAllWork'),
    sessionId: identifierSchema
  }),
  reorderWorkInputSchema.extend({ operation: z.literal('reorderWork') }),
  editWorkInputSchema.extend({ operation: z.literal('editWork') }),
  workIdInputSchema.extend({ operation: z.literal('startWork') }),
  startSessionInputSchema.extend({
    operation: z.literal('startSession')
  }),
  forkSessionInputSchema.omit({ copyHistory: true }).extend({
    operation: z.literal('forkSession'),
    copyHistory: z.literal(true).optional()
  }),
  forkSessionWithoutHistorySchema,
  z.object({
    operation: z.literal('summarize'),
    sessionId: identifierSchema,
    commandId: identifierSchema.optional(),
    above: commandTargetSchema.optional(),
    below: commandTargetSchema.optional(),
    summary: z.string().optional(),
    instructions: z.string().optional(),
    includeUserMessages: z.boolean().optional(),
    writeTranscriptFile: z.boolean().optional(),
    prompt: z.string().optional(),
    summarizer: z
      .object({
        provider: identifierSchema.optional(),
        model: z.string().min(1).optional(),
        settings: resolvedSelectionSchema.shape.settings.optional()
      })
      .optional()
  }),
  deleteSessionInputSchema.extend({
    operation: z.literal('deleteSession')
  }),
  z.object({
    operation: z.literal('restoreTo'),
    sessionId: identifierSchema,
    commandId: identifierSchema.optional(),
    at: commandTargetSchema,
    handoff: z.string().optional()
  }),
  z.object({
    operation: z.literal('setHostTools'),
    sessionId: identifierSchema,
    hostTools: z.array(z.string()),
    ifBusy: z.enum(['fail', 'skip']).optional()
  }),
  changeSelectionInputSchema.extend({
    operation: z.literal('changeSelection')
  }),
  z.object({
    operation: z.literal('planSwitch'),
    sessionId: identifierSchema,
    provider: identifierSchema,
    model: z.string().min(1).optional()
  }),
  z.object({
    operation: z.literal('handoff'),
    sessionId: identifierSchema,
    provider: identifierSchema,
    model: z.string().min(1).optional(),
    template: Handoff.schema.template.optional(),
    history: z.enum(['active', 'all']).optional(),
    limits: z
      .union([
        z.literal(false),
        z.object({
          messageChars: z.number().optional(),
          recentToolCalls: z.number().nonnegative().int().optional(),
          toolArgsChars: z.number().nonnegative().int().optional(),
          toolResultChars: z.number().nonnegative().int().optional(),
          answerChars: z.number().optional(),
          firstTurns: z.number().optional(),
          middleTurns: z.number().optional(),
          lastTurns: z.number().optional()
        })
      ])
      .optional(),
    summary: z
      .union([z.literal(true), z.object({ words: z.number().optional() })])
      .optional()
  }),
  z.object({
    operation: z.literal('summarizeRange'),
    sessionId: identifierSchema,
    above: z.object({ messageId: identifierSchema }).optional(),
    below: z.object({ messageId: identifierSchema }).optional(),
    words: z.number().optional(),
    prompt: z.string().optional(),
    fallback: z.literal(false).optional()
  }),
  z.object({
    operation: z.literal('readTurns'),
    sessionId: identifierSchema,
    above: z.object({ messageId: identifierSchema }).optional(),
    below: z.object({ messageId: identifierSchema }).optional(),
    after: identifierSchema.optional(),
    original: z.boolean().optional(),
    toolDetails: z.boolean().optional(),
    fromTurn: TurnId.schema.optional(),
    toTurn: TurnId.schema.optional()
  }),
  z.object({
    operation: z.literal('readConversation'),
    sessionId: identifierSchema,
    fromTurn: TurnId.schema.optional(),
    toTurn: TurnId.schema.optional()
  }),
  z.object({
    operation: z.literal('ask'),
    sessionId: identifierSchema,
    prompt: z.string()
  }),
  z.object({
    operation: z.literal('switchSession'),
    harnessOptions: harnessOptionsSchema.optional(),
    sessionId: identifierSchema,
    commandId: identifierSchema.optional(),
    provider: identifierSchema,
    model: z.string().min(1),
    settings: resolvedSelectionSchema.shape.settings.optional(),
    handoff: z.string().min(1),
    fullHandoff: z.string().optional(),
    throughEventId: Handoff.schema.result.shape.throughEventId,
    built: Handoff.schema.built.optional()
  }),
  z.object({
    operation: z.literal('send'),
    sessionId: identifierSchema,
    prompt: z.string(),
    images: z.array(imageInputSchema).readonly().optional(),
    commandId: identifierSchema.optional(),
    metadata: jsonObjectSchema.optional(),
    role: messageRoleSchema.optional(),
    queue: z.boolean().optional()
  }),
  z.object({
    operation: z.literal('stop'),
    sessionId: identifierSchema,
    commandId: identifierSchema.optional()
  }),
  z.object({
    operation: z.literal('releaseQueue'),
    sessionId: identifierSchema,
    commandId: identifierSchema.optional()
  }),
  z.object({
    operation: z.literal('continueTurn'),
    sessionId: identifierSchema,
    commandId: identifierSchema.optional()
  }),
  z.object({
    operation: z.literal('setGoal'),
    sessionId: identifierSchema,
    objective: z.string(),
    tokenBudget: z.number().optional(),
    commandId: identifierSchema.optional()
  }),
  ...(['pauseGoal', 'resumeGoal', 'clearGoal'] as const).map(operation =>
    z.object({
      operation: z.literal(operation),
      sessionId: identifierSchema,
      commandId: identifierSchema.optional()
    })
  ),
  z.object({
    operation: z.literal('restartAgent'),
    sessionId: identifierSchema
  }),
  z.object({
    operation: z.literal('answerApproval'),
    ...approvalAnswerFields
  }),
  answerApprovalWithContentSchema,
  z.object({
    operation: z.literal('declineQuestion'),
    sessionId: identifierSchema,
    questionId: z.string().min(1),
    metadata: jsonObjectSchema.optional(),
    commandId: identifierSchema.optional()
  }),
  z.object({
    operation: z.literal('compact'),
    sessionId: identifierSchema,
    instructions: z.string().optional(),
    commandId: identifierSchema.optional()
  }),
  z.object({
    operation: z.literal('answerQuestion'),
    sessionId: identifierSchema,
    questionId: z.string().min(1),
    answers: questionAnswersSchema,
    metadata: jsonObjectSchema.optional(),
    commandId: identifierSchema.optional()
  }),
  z.object({
    operation: z.literal('getSession'),
    sessionId: identifierSchema
  }),
  z.object({
    operation: z.literal('listSessions')
  }),
  z.object({ operation: z.literal('leftAtOpen') }),
  z.object({ operation: z.literal('versionsInUse') }),
  z.object({
    operation: z.literal('read'),
    sessionId: identifierSchema,
    after: z
      .union([identifierSchema, conversationCursorSchema])
      .nullable()
      .optional(),
    before: identifierSchema.optional(),
    messages: z.number().int().positive().optional(),
    raw: z.boolean().optional(),
    types: z.array(z.string().min(1)).optional()
  }),
  z.object({
    operation: z.literal('readAfterEntries'),
    sessionId: identifierSchema,
    after: conversationCursorSchema,
    entries: z.number().int().positive(),
    raw: z.boolean().optional(),
    types: z.array(z.string().min(1)).optional()
  }),
  typedEntryWindowSchema.extend({
    operation: z.literal('readEntries')
  }),
  // Older endpoints strip unknown fields on readEntries. An unfamiliar
  // operation makes them refuse a budget they cannot enforce.
  typedEntryWindowSchema.extend({
    operation: z.literal('readEntriesWithBudget'),
    maxDecodeBytes: z.number().int().positive()
  }),
  z.object({
    operation: z.literal('subscribe'),
    sessionId: identifierSchema,
    after: z.union([identifierSchema, conversationCursorSchema]).nullable(),
    raw: z.boolean().optional(),
    types: z.array(z.string().min(1)).optional()
  }),
  z.object({ operation: z.literal('stopEverything') })
])

export type ServeRequest = z.infer<typeof serveRequestSchema>

export const serveResponseSchemas = {
  status: providerStatusSchema,
  checkForUpdate: z
    .object({
      current: z.string().nullable(),
      latest: z.string(),
      available: z.boolean()
    })
    .nullable(),
  startSignIn: signInLinkSchema,
  submitSignIn: z.null(),
  setup: resolvedProviderSetupSchema,
  install: installFrameSchema,
  cancelInstall: z.null(),
  listCatalogue: catalogueSchema,
  usageHistory: usageHistorySchema,
  planLimits: accountLimitsSchema.nullable(),
  listCommands: commandListSchema,
  readResource: resourceReadSchema,
  callTool: toolCallResultSchema,
  listWork: listWorkResultSchema,
  cancelWork: workReplySchema,
  cancelAllWork: workReplySchema,
  readWorkOutput: workOutputSchema,
  reorderWork: workReplySchema,
  editWork: workReplySchema,
  startWork: workReplySchema,
  startSession: z.object({
    sessionId: identifierSchema
  }),
  forkSession: forkSessionResultSchema,
  forkSessionWithoutHistory: forkSessionResultSchema,
  summarize: summarizeResultSchema,
  summarizeRange: summarizeRangeResultSchema,
  restoreTo: restoreResultSchema,
  setHostTools: setHostToolsResultSchema,
  planSwitch: Handoff.schema.plan,
  handoff: Handoff.schema.result,
  readConversation: z.object({
    turns: z.array(TurnIndex.conversationTurnSchema),
    items: z.array(conversationItemSchema),
    activeFrom: activeFromSchema.exactOptional(),
    historyVersion: historyVersionSchema.exactOptional()
  }),
  ask: z.object({ text: z.string(), usage: summaryUsageSchema.optional() }),
  switchSession: Handoff.schema.switched,
  deleteSession: z.null(),
  changeSelection: resolvedSelectionSchema,
  send: sendRouteSchema,
  stop: stopResultSchema,
  releaseQueue: releaseQueueResultSchema,
  continueTurn: continueTurnResultSchema,
  setGoal: goalResultSchema,
  pauseGoal: goalResultSchema,
  resumeGoal: goalResultSchema,
  clearGoal: goalResultSchema,
  restartAgent: z.object({ restarted: z.literal(true) }),
  answerApproval: z.object({ outcome: approvalOutcomeSchema }),
  answerApprovalWithContent: z.object({ outcome: approvalOutcomeSchema }),
  answerQuestion: answerResultSchema,
  declineQuestion: answerResultSchema,
  compact: compactResultSchema,
  getSession: z.union([
    sessionViewSchema.extend({
      activeFrom: activeFromSchema.exactOptional(),
      historyVersion: historyVersionSchema.exactOptional(),
      epoch: z.string().exactOptional(),
      lastSeq: sequenceNumberSchema.nullable().exactOptional(),
      lastEntryId: identifierSchema.nullable(),
      lastTurn: turnCompletedEntrySchema
        .and(z.object({ seq: sequenceNumberSchema.exactOptional() }))
        .nullable()
    }),
    unreadableSessionSchema
  ]),
  listSessions: z
    .array(z.union([sessionViewSchema, unreadableSessionSchema]))
    .readonly(),
  leftAtOpen: z.array(leftAtOpenSchema).readonly(),
  versionsInUse: hyperVersionsSchema,
  read: publicEntrySchema,
  readAfterEntries: publicEntrySchema,
  readEntries: publicEntrySchema,
  readEntriesWithBudget: publicEntrySchema,
  readTurns: conversationPartSchema,
  subscribe: publicEntrySchema,
  stopEverything: z.null()
} as const satisfies Record<ServeRequest['operation'], z.ZodType>

export type ServeOperation = keyof typeof serveResponseSchemas

export type ServeResponseMap = {
  [Operation in ServeOperation]: z.infer<
    (typeof serveResponseSchemas)[Operation]
  >
}
