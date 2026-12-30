import { listify, mapValues } from 'radash'
import { z } from 'zod'
import {
  failureDataSchema,
  failureKindSchema,
  HyperFailure,
  hyperFailureFieldsSchema,
  hyperRefusalSchema,
  unreachable
} from '../failure.js'
import {
  contextWindowSchema,
  resolvedSelectionSchema,
  settingsSchema
} from '../providers/catalogue.js'
import { identifierSchema } from './id.js'
import { instantSchema } from './instant.js'
import {
  harnessOptionsSchema,
  jsonObjectSchema,
  jsonValueSchema
} from './json.js'
import { namedModelSchema } from './model-name.js'
import { imageInputSchema } from './outgoing-text.js'
import { planKinds } from './plan-id.js'
import { TurnId } from './turn-id.js'

/** The role a message has for the model. Absent in a record means 'user'. */
export const messageKindSchema = z.enum(['user', 'system', 'assistant'])
/**
 * The role a message has for the model.
 *
 * @useDeclaredType
 */
export type MessageKind = z.infer<typeof messageKindSchema>
/** The roles a record writes: 'user' is the absence of a kind. */
const writtenKindSchema = z.enum(['system', 'assistant'])

export const turnOutcomeSchema = z.enum([
  'completed',
  'interrupted',
  'stopped',
  'failed'
])
/**
 * How a turn ended.
 *
 * @useDeclaredType
 */
export type TurnOutcome = z.infer<typeof turnOutcomeSchema>

export type { FailureKind } from '../failure.js'

const turnFailureSchema = failureDataSchema.extend({
  message: z.string().min(1)
})

/**
 * Why a turn failed.
 *
 * @useDeclaredType
 */
export type TurnFailure = z.infer<typeof turnFailureSchema>

const vendorIdentifier = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/

// A signal name as Node reports one, checked at run time: the type is erased
// and some callers pass vendor text through it.
const signalName = /^SIG[A-Z0-9]{1,12}(?:[+-][0-9]{1,2})?$/

/**
 * Shared pieces of a `vendorCode`. A provider may compose them (for example
 * `${variant} ${VendorCode.http(status)}`); composite forms stay that
 * provider's own, since `vendorCode` is a diagnostic string no consumer parses.
 */
const VendorCode = {
  /** An HTTP status: an integer 100–599 becomes `http <status>`, else null. */
  http: (status: number | null | undefined): `http ${number}` | null =>
    status !== null &&
    status !== undefined &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
      ? `http ${status}`
      : null,
  /** A vendor's own error name: a letter, then letters, digits, `_` or `-`,
   * at most 40 characters; anything else is null. */
  name: (value: string | null | undefined): string | null =>
    value !== null && value !== undefined && vendorIdentifier.test(value)
      ? value
      : null,
  /** A process exit: `signal <NAME>` when killed by a valid signal (a signal
   * wins when both are set), else `exit <n>` for an integer status
   * 0–4294967295 (including `exit 0`): Windows reports a crashed child's
   * status as an unsigned 32-bit NTSTATUS (0xC0000005 is 3221225477). A
   * malformed signal counts as none; anything else is null. */
  exit: ({
    status,
    signal
  }: {
    status: number | null
    signal: NodeJS.Signals | null
  }): `signal ${NodeJS.Signals}` | `exit ${number}` | null => {
    if (typeof signal === 'string' && signalName.test(signal)) {
      return `signal ${signal}`
    }
    return typeof status === 'number' &&
      Number.isInteger(status) &&
      status >= 0 &&
      status <= 4_294_967_295
      ? `exit ${status}`
      : null
  }
}

export const TurnFailure = {
  other: (message: string): TurnFailure => ({
    kind: 'other',
    resetsAt: null,
    vendorCode: null,
    message
  }),
  vendorCode: VendorCode,
  /**
   * A vendor process that exited mid-turn, as Node reports it (`exit` gives
   * a status or a signal): `signal <NAME>` when killed by a signal, else
   * `exit <n>` (including `exit 0`). Whether Hyper caused the exit, and how
   * long to wait to confirm it, stay with each provider.
   */
  exited: (
    exit: {
      status: number | null
      signal: NodeJS.Signals | null
    },
    provider: string
  ): TurnFailure => ({
    kind: 'provider-unavailable',
    resetsAt: null,
    provider,
    vendorCode: VendorCode.exit(exit),
    message:
      VendorCode.exit(exit) === null
        ? 'The agent exited.'
        : `The agent exited (${VendorCode.exit(exit)}).`
  })
}

export { instantSchema }

const envelope = {
  formatVersion: z.literal(1),
  id: identifierSchema,
  sessionId: identifierSchema,
  at: instantSchema,
  turnId: z.string().min(1).optional(),
  itemId: z.string().min(1).optional(),
  helperId: z.string().min(1).optional()
}

/** The fields every event carries: identity, time, and where it belongs. */
export type EnvelopeKey = keyof typeof envelope

const toolKindSchema = z.enum([
  'command',
  'file-change',
  'web-search',
  'mcp',
  'other'
])

export type ToolKind = z.infer<typeof toolKindSchema>

/** Maximum length for callers that bound a tool subject. */
export const toolSubjectMaxLength = 300

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** The longest prefix of `text` within `maxCodePoints` code points that ends
 * on a character (grapheme) boundary. */
export const cutOnGraphemes = (text: string, maxCodePoints: number): string =>
  [...graphemes.segment(text)].reduce(
    (cut, { segment }) => {
      const size = cut.size + [...segment].length
      return cut.full || size > maxCodePoints
        ? { ...cut, full: true }
        : { text: cut.text + segment, size, full: false }
    },
    { text: '', size: 0, full: false }
  ).text

/**
 * A command's subject: a label for the tool row, never the approval target.
 * It is the command's first non-blank line that is not a shell comment,
 * trimmed; later lines can do other work, and the full command stays in the
 * tool's `input`. Omitted when every line is blank or a comment.
 */
export const commandToolSubject = (command: string): string | null => {
  const line = command
    .split(/\r\n|[\n\r]/)
    .map(part => part.trim())
    .find(part => part.length > 0 && !part.startsWith('#'))
  return line ?? null
}

export const toolStatusSchema = z.enum(['completed', 'failed', 'stopped'])

export type ToolStatus = z.infer<typeof toolStatusSchema>

const labelSchema = z.enum(['commentary', 'partial_answer', 'final_answer'])

const imageExtras = {
  mediaType: z.string().exactOptional(),
  prompt: z.string().exactOptional()
}

// First matching arm wins. path, then url, then data.
export const imageRefSchema = z.union([
  z.object({
    path: z.string(),
    url: z.string().min(1).exactOptional(),
    data: z.string().exactOptional(),
    ...imageExtras
  }),
  z.object({
    url: z.string().min(1),
    path: z.string().exactOptional(),
    data: z.string().exactOptional(),
    ...imageExtras
  }),
  z.object({
    data: z.string(),
    path: z.string().exactOptional(),
    url: z.string().min(1).exactOptional(),
    ...imageExtras
  })
])

// First matching arm wins. url, then path, then an anchorless quote.
const citationSchema = z.union([
  z.object({
    url: z.string().min(1),
    title: z.string().exactOptional(),
    cited: z.string().exactOptional(),
    note: z.string().exactOptional()
  }),
  z.object({
    path: z.string().min(1),
    lineStart: z.number().int().exactOptional(),
    lineEnd: z.number().int().exactOptional(),
    title: z.string().exactOptional(),
    cited: z.string().exactOptional(),
    note: z.string().exactOptional()
  }),
  z.object({
    cited: z.string(),
    title: z.string().exactOptional()
  })
])

export const resourceDisplaySchema = z.enum(['inline', 'fullscreen'])

const resourceSchema = z.object({
  uri: z.string().min(1),
  name: z.string().exactOptional(),
  title: z.string().exactOptional(),
  mediaType: z.string().exactOptional(),
  display: resourceDisplaySchema.exactOptional()
})

/**
 * A page a tool call produced, present only when the harness or the tool's
 * MCP server declared one. `resource`: a page the consumer reads with
 * `readResource()` and renders itself (an MCP App): `server` and `tool` as
 * the harness names them, `uri` as declared, `display` when the harness says
 * which display the tool prefers, and `declaration`, the tool's own UI
 * declaration unchanged, when the harness passes it. `link`: a page that
 * already lives at a web address the harness gave.
 */
export const toolPageSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('resource'),
    server: z.string().min(1),
    tool: z.string().min(1),
    uri: z.string().min(1),
    display: resourceDisplaySchema.exactOptional(),
    declaration: jsonValueSchema.exactOptional()
  }),
  z.object({
    kind: z.literal('link'),
    url: z.string().min(1),
    title: z.string().exactOptional()
  })
])

/**
 * A page a tool call declared: a resource to read with `readResource()`, or
 * a web link.
 *
 * @useDeclaredType
 */
export type ToolPage = z.infer<typeof toolPageSchema>

const searchHitSchema = z.object({
  title: z.string().exactOptional(),
  url: z.string().exactOptional(),
  snippet: z.string().exactOptional()
})

const fileBody = {
  before: z.string().exactOptional(),
  after: z.string().exactOptional(),
  diff: z.string().exactOptional(),
  additions: z.number().int().nonnegative().exactOptional(),
  deletions: z.number().int().nonnegative().exactOptional()
}

const fileChangeSchema = z.discriminatedUnion('kind', [
  z.object({
    path: z.string().min(1),
    kind: z.literal('add'),
    ...fileBody
  }),
  z.object({
    path: z.string().min(1),
    kind: z.literal('delete'),
    ...fileBody
  }),
  z.object({
    path: z.string().min(1),
    kind: z.literal('update'),
    moveTo: z.string().min(1).exactOptional(),
    ...fileBody
  })
])

const planStepSchema = z.object({
  text: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  active: z.string().exactOptional(),
  priority: z.enum(['high', 'medium', 'low']).exactOptional()
})

/**
 * An image in a conversation: a path, a link or base64 data.
 *
 * @useDeclaredType
 */
export type ImageRef = z.infer<typeof imageRefSchema>
export type Citation = z.infer<typeof citationSchema>
export type Resource = z.infer<typeof resourceSchema>
export type SearchHit = z.infer<typeof searchHitSchema>
export type FileChange = z.infer<typeof fileChangeSchema>
export type PlanStep = z.infer<typeof planStepSchema>

const planFields = {
  ...envelope,
  type: z.literal('plan'),
  planId: z.string().min(1),
  role: z.enum(planKinds).exactOptional()
}

const planSnapshotSchema = z.object({
  ...planFields,
  state: z.literal('snapshot'),
  text: z.string().exactOptional(),
  steps: z.array(planStepSchema).exactOptional(),
  explanation: z.string().exactOptional()
})

const planClearedSchema = z.object({
  ...planFields,
  state: z.literal('cleared')
})

const planSchema = z.discriminatedUnion('state', [
  planSnapshotSchema,
  planClearedSchema
])

const sessionStartedSchema = z.object({
  ...envelope,
  type: z.literal('session.started'),
  provider: identifierSchema,
  folder: z.string().min(1),
  model: z.string().min(1),
  modelName: namedModelSchema.optional(),
  settings: settingsSchema.optional()
})

export const forkOriginSchema = z.object({
  sessionId: identifierSchema,
  bindingId: identifierSchema,
  throughTurn: TurnId.schema.nullable(),
  /**
   * Whether the vendor keeps the forked session only while its process
   * runs. Such a session does not outlive the manager that made it.
   */
  ephemeral: z.boolean()
})

const sessionForkedSchema = z.object({
  ...envelope,
  type: z.literal('session.forked'),
  from: forkOriginSchema
})

const compactedUserMessageSchema = z.object({
  turnId: TurnId.schema,
  messageId: z.string().min(1),
  text: z.string(),
  truncated: z.boolean()
})

const sessionCompactedSchema = z.object({
  ...envelope,
  type: z.literal('session.compacted'),
  summaryUsage: z.lazy(() => summaryUsageSchema).optional(),
  compactionId: identifierSchema,
  direction: z.enum(['up', 'down']),
  pivotTurn: TurnId.schema,
  collapsedTurns: z.object({
    from: TurnId.schema,
    to: TurnId.schema
  }),
  collapsedTurnIds: z.array(TurnId.schema),
  collapsedEventIds: z.array(z.string().min(1)),
  summary: z.string(),
  composedText: z.string(),
  handoff: z.string(),
  userMessages: z.array(compactedUserMessageSchema),
  filesChanged: z.array(z.string()),
  transcriptPath: z.string().min(1).nullable(),
  fromBindingId: identifierSchema,
  toBindingId: identifierSchema,
  nativePrefix: z.boolean()
})

/**
 * What a harness says about one compaction. Each field is absent when the
 * harness did not give it. `commandId` names the `compact()` call the attempt
 * answers. `trigger` is `manual` when the harness says so or the attempt
 * answers `compact()`, and `auto` only when the harness says so.
 */
const compactionFacts = {
  commandId: z.string().min(1).exactOptional(),
  trigger: z.enum(['manual', 'auto']).exactOptional()
}

const compactionStartedSchema = z.object({
  ...envelope,
  turnId: z.string().min(1).nullable(),
  type: z.literal('compaction.started'),
  attemptId: identifierSchema,
  ...compactionFacts
})

const compactionFinishedSchema = z.object({
  ...envelope,
  turnId: z.string().min(1).nullable(),
  type: z.literal('compaction.finished'),
  attemptId: identifierSchema,
  outcome: z.enum(['completed', 'failed', 'cancelled', 'interrupted']),
  message: z.string().nullable(),
  ...compactionFacts,
  tokensBefore: z.number().int().nonnegative().exactOptional(),
  tokensAfter: z.number().int().nonnegative().exactOptional(),
  durationMs: z.number().nonnegative().exactOptional(),
  /** The whole summary the harness wrote, unchanged. */
  summary: z.string().exactOptional(),
  /**
   * The harness says the model could not write a summary, so it kept a
   * trimmed copy of the conversation instead.
   */
  fallback: z.literal(true).exactOptional(),
  /**
   * The harness refused the request because a turn was running. No
   * compaction started; `compact()` throws this refusal.
   */
  refusal: z.literal('turn-running').exactOptional(),
  /**
   * Hyper ended the attempt because the consumer stopped the session
   * before the harness started it. The harness reported nothing.
   */
  by: z.literal('stop').exactOptional()
})

const sessionRestoredSchema = z.object({
  ...envelope,
  type: z.literal('session.restored'),
  restorationId: identifierSchema,
  pivotTurn: TurnId.schema,
  keptTurnIds: z.array(TurnId.schema),
  discardedTurns: z.object({
    from: TurnId.schema,
    to: TurnId.schema
  }),
  discardedTurnIds: z.array(TurnId.schema),
  discardedEventIds: z.array(z.string().min(1)),
  restoredMessageText: z.string(),
  handoff: z.string().nullable(),
  fromBindingId: identifierSchema,
  toBindingId: identifierSchema,
  nativePrefix: z.boolean()
})

/** Read conversation changes recorded in saved session history. */
const sessionReboundSchema = z.object({
  ...envelope,
  type: z.literal('session.rebound'),
  fromBindingId: identifierSchema,
  toBindingId: identifierSchema,
  hostTools: z.array(z.string()),
  handoff: z.string().nullable()
})

const sessionSwitchedSchema = z.object({
  ...envelope,
  type: z.literal('session.switched'),
  from: z.object({
    bindingId: identifierSchema,
    provider: identifierSchema,
    model: z.string().min(1),
    modelName: namedModelSchema.optional(),
    /** The last entry the leaving binding saw: the one before this. */
    seenThrough: identifierSchema.nullable()
  }),
  to: z.object({
    bindingId: identifierSchema,
    provider: identifierSchema,
    model: z.string().min(1),
    modelName: namedModelSchema.optional(),
    settings: settingsSchema,
    resumed: z.boolean()
  }),
  mode: z.enum(['full', 'delta']),
  turns: z.object({
    first: TurnId.schema.nullable(),
    last: TurnId.schema.nullable()
  }),
  /**
   * The turns the handoff text carries, by display id. Absent, with
   * `omitted`, when the caller wrote its own text and gave no built facts.
   */
  included: z.array(TurnId.schema).optional(),
  /** What the handoff text left out: whole turns, or the parts it cut. */
  omitted: z.array(TurnId.refSchema).optional(),
  attachments: z.array(z.object({ path: z.string(), readable: z.boolean() })),
  forkSummary: z.enum(['used', 'unsupported', 'unavailable', 'failed']),
  handoff: z.string(),
  estimatedTokens: z.number().int().nonnegative().optional(),
  /**
   * True when the target took the session's appended system prompt
   * (`appendSystemPrompt`) inline in front of the handoff (a new binding on a
   * provider with `support.handoff.inlineContext`), so the model received
   * context, a blank line, then `handoff`.
   */
  deliveredWithContext: z.boolean().optional()
})

const sessionHandoffEntrySchema = z.object({
  ...envelope,
  type: z.literal('session.handoff'),
  switchEntryId: identifierSchema,
  /** The `turn.started` entry of the turn that delivered the handoff. */
  turnStartedId: z.string().min(1),
  /**
   * What the delivered text carried: the switch's own `mode`, or `full`
   * when a resumed binding's vendor session was gone and it took the
   * whole conversation instead. Absent on lines older code wrote.
   */
  mode: z.enum(['full', 'delta']).optional()
})

/**
 * A pending handoff delivered. Lines written before the field was named
 * `turnStartedId` carry the same fact as `turnId`; they read as
 * `turnStartedId`, so a reader holds one shape.
 */
const sessionHandoffSchema = sessionHandoffEntrySchema
  .extend({ turnStartedId: z.string().min(1).optional() })
  .transform((entry, context): z.infer<typeof sessionHandoffEntrySchema> => {
    if (entry.turnStartedId !== undefined)
      return { ...entry, turnStartedId: entry.turnStartedId }
    const { turnId, ...rest } = entry
    if (turnId === undefined) {
      context.addIssue({
        code: 'custom',
        message: 'A handoff names the turn that delivered it.',
        path: ['turnStartedId']
      })
      return z.NEVER
    }
    return { ...rest, turnStartedId: turnId }
  })

const sessionStateSchema = z.object({
  ...envelope,
  type: z.literal('session.state'),
  state: z.enum(['idle', 'working', 'waiting', 'failed']),
  since: instantSchema
})

/**
 * Who started a turn. Absent: a message did, the way every turn starts
 * through the session manager. `vendor`: the vendor started it on its own,
 * with no message before it (for example to report a background task that
 * finished). The provider declares `support.vendorTurns` to write one.
 * `continue`: `continueTurn()` did, carrying on the cut-off turn `turnId`
 * with no new message.
 */
/**
 * Why the harness started a turn by itself, as far as the harness says:
 * the held work behind it and what it was. Absent when the harness gives
 * no reason.
 */
export const turnCauseSchema = z.strictObject({
  workId: z.string().min(1).exactOptional(),
  what: z.enum([
    'schedule',
    'task-done',
    'monitor',
    'queued',
    'helper-done',
    'goal',
    'other'
  ])
})

/**
 * Why the harness started a turn by itself.
 *
 * @useDeclaredType
 */
export type TurnCause = z.infer<typeof turnCauseSchema>

export const turnStartedBySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('vendor'),
    cause: turnCauseSchema.exactOptional()
  }),
  z.strictObject({ kind: z.literal('continue'), turnId: z.string().min(1) })
])

const heldWorkStates = [
  'pending',
  'running',
  'done',
  'failed',
  'cancelled'
] as const

const heldWorkCommon = {
  /** The harness's own id for it. */
  workId: z.string().min(1),
  state: z.enum(heldWorkStates),
  /** The turn whose tool call made it, when the harness says. */
  createdInTurn: z.string().min(1).exactOptional(),
  toolCallId: z.string().min(1).exactOptional(),
  /** The harness's own description, when it gives one. */
  title: z.string().exactOptional(),
  /** The harness's original, unchanged. */
  raw: jsonValueSchema
}

/**
 * Work the harness is holding outside the turn being watched: a task
 * running now, a schedule that will start work later, or a message the
 * harness will start by itself. Every field is the harness's own; an
 * absent field means the harness didn't say.
 */
export const heldWorkSchema = z.discriminatedUnion('kind', [
  z.object({
    ...heldWorkCommon,
    kind: z.literal('task'),
    what: z.enum(['command', 'agent', 'monitor', 'other']),
    command: z.string().exactOptional(),
    exitCode: z.number().int().exactOptional(),
    outputPath: z.string().exactOptional(),
    helperId: z.string().min(1).exactOptional()
  }),
  z.object({
    ...heldWorkCommon,
    kind: z.literal('schedule'),
    prompt: z.string().exactOptional(),
    /**
     * When it runs, as structured as the harness gives it: absent when the
     * harness gives only a description (then in `title`). A one-off carries
     * a time (`at`) or a delay from the creating tool call (`afterMs`),
     * whichever the harness says; Hyper computes neither from the other.
     */
    when: z
      .discriminatedUnion('kind', [
        z.object({
          kind: z.literal('once'),
          at: instantSchema.exactOptional(),
          afterMs: z.number().nonnegative().exactOptional()
        }),
        z.object({
          kind: z.literal('every'),
          intervalMs: z.number().nonnegative()
        }),
        z.object({ kind: z.literal('cron'), expression: z.string().min(1) })
      ])
      .exactOptional(),
    nextAt: instantSchema.exactOptional(),
    lastAt: instantSchema.exactOptional(),
    expiresAt: instantSchema.exactOptional(),
    runs: z.number().int().nonnegative().exactOptional()
  }),
  z.object({
    ...heldWorkCommon,
    kind: z.literal('queued'),
    text: z.string(),
    position: z.number().int().nonnegative().exactOptional()
  })
])

/**
 * Work the harness holds outside the current turn: a running task, a
 * schedule or a queued message.
 *
 * @useDeclaredType
 */
export type HeldWork = z.infer<typeof heldWorkSchema>
/** The kinds of held work. */
export type HeldWorkKind = HeldWork['kind']

const workChangedSchema = z.object({
  ...envelope,
  type: z.literal('work.changed'),
  work: heldWorkSchema
})

/**
 * Held work ended. `done`: it finished, or the harness let it expire
 * (nobody cancelled it); `failed`: it ended in failure; `cancelled`: a
 * cancel ended it. The harness's own report and reason are in `raw`.
 */
const workEndedSchema = z.object({
  ...envelope,
  type: z.literal('work.ended'),
  workId: z.string().min(1),
  state: z.enum(['done', 'failed', 'cancelled']),
  /** The harness's own report of the end, with its reason. */
  raw: jsonValueSchema
})

export type TurnStartedBy = z.infer<typeof turnStartedBySchema>

/**
 * A user message the harness reports that this Hyper did not send, such as
 * one another client queued for the same conversation. Absent on messages
 * sent through Hyper. `clientId` is the harness's id for the message, as given.
 */
export const messageSentBySchema = z.strictObject({
  kind: z.literal('vendor'),
  clientId: z.string().min(1).exactOptional()
})

export type MessageSentBy = z.infer<typeof messageSentBySchema>

const turnStartedSchema = z.object({
  ...envelope,
  type: z.literal('turn.started'),
  startedBy: turnStartedBySchema.exactOptional()
})

const turnConfirmedSchema = z.object({
  ...envelope,
  type: z.literal('turn.confirmed'),
  turnId: z.string().min(1),
  commandId: identifierSchema,
  evidence: jsonValueSchema
})

const turnCompletedFields = {
  ...envelope,
  type: z.literal('turn.completed'),
  /**
   * Why the harness started this turn by itself, when it says so only at
   * the turn's end. A consumer takes whichever of this and
   * `turn.started.startedBy.cause` it sees first.
   */
  cause: turnCauseSchema.exactOptional()
}

/**
 * Present only when Hyper quit or crashed under the turn, and no Stop had
 * ended it: the closing time after a quit, and after a crash the last
 * thing logged before. Set by the manager alone.
 */
const cutOffField = { cutOffAt: instantSchema.exactOptional() }

const turnEndedSchemas = [
  z
    .object({
      ...turnCompletedFields,
      outcome: z.literal('completed')
    })
    .strict(),
  z
    .object({
      ...turnCompletedFields,
      outcome: z.literal('interrupted')
    })
    .strict(),
  z
    .object({
      ...turnCompletedFields,
      outcome: z.literal('stopped'),
      ...cutOffField
    })
    .strict()
] as const

const turnFailedFields = {
  ...turnCompletedFields,
  outcome: z.literal('failed'),
  error: z.string().min(1),
  ...cutOffField
}

// A failed turn written now always says why it failed.
const turnCompletedSchema = z.discriminatedUnion('outcome', [
  ...turnEndedSchemas,
  z.object({ ...turnFailedFields, failure: turnFailureSchema }).strict()
])

// A log written before the failure field existed still reads.
export const turnCompletedEntrySchema = z.discriminatedUnion('outcome', [
  turnEndedSchemas[0].strip(),
  turnEndedSchemas[1].strip(),
  turnEndedSchemas[2].strip(),
  z.object({
    ...turnFailedFields,
    failure: turnFailureSchema
      .extend({ kind: failureKindSchema.catch('other') })
      .optional()
  })
])

const messageUserSchema = z.object({
  ...envelope,
  type: z.literal('message.user'),
  batchId: identifierSchema.exactOptional(),
  text: z.string(),
  steer: z.boolean(),
  /** The message was sent, but its arrival has not been confirmed. */
  unconfirmed: z.literal(true).exactOptional(),
  metadata: jsonObjectSchema.exactOptional(),
  kind: writtenKindSchema.exactOptional(),
  messageId: identifierSchema.exactOptional(),
  images: z.array(imageRefSchema).exactOptional(),
  sentBy: messageSentBySchema.exactOptional()
})

const messageQueuedSchema = z.object({
  ...envelope,
  type: z.literal('message.queued'),
  actNow: z.literal(true).exactOptional(),
  messageId: identifierSchema,
  text: z.string(),
  images: z.array(imageInputSchema).exactOptional(),
  metadata: jsonObjectSchema.exactOptional(),
  kind: writtenKindSchema.exactOptional()
})

const messageResolvedSchema = z.discriminatedUnion('outcome', [
  z.object({
    ...envelope,
    type: z.literal('message.resolved'),
    messageId: identifierSchema,
    outcome: z.literal('delivered')
  }),
  z.object({
    ...envelope,
    type: z.literal('message.resolved'),
    messageId: identifierSchema,
    outcome: z.literal('failed'),
    reason: z.string().min(1),
    failure: hyperFailureFieldsSchema.exactOptional()
  }),
  z.object({
    ...envelope,
    type: z.literal('message.resolved'),
    messageId: identifierSchema,
    outcome: z.literal('unknown'),
    reason: z.string().min(1),
    failure: hyperFailureFieldsSchema.exactOptional()
  })
])

const textDeltaSchema = z.object({
  ...envelope,
  type: z.literal('text.delta'),
  text: z.string(),
  label: labelSchema.exactOptional(),
  delivery: z.literal('async').exactOptional()
})

const textCompletedSchema = z.object({
  ...envelope,
  type: z.literal('text.completed'),
  text: z.string(),
  label: labelSchema.exactOptional(),
  delivery: z.literal('async').exactOptional(),
  citations: z.array(citationSchema).exactOptional()
})

/**
 * Reasoning text as it streams. An empty `text` means a reasoning item has
 * started; it is sent at most once per item. The start signal is optional (a
 * provider that cannot see the start leaves it out), so consumers must not
 * depend on it.
 */
const reasoningDeltaSchema = z.object({
  ...envelope,
  type: z.literal('reasoning.delta'),
  text: z.string()
})

const reasoningCompletedSchema = z.object({
  ...envelope,
  type: z.literal('reasoning.completed'),
  text: z.string()
})

const toolStartedFields = {
  ...envelope,
  type: z.literal('tool.started'),
  toolCallId: z.string().min(1),
  name: z.string().min(1),
  input: z.string(),
  /** Subjects with control or format characters, or over 300 characters, are omitted at the session write boundary. */
  subject: z.string().min(1).exactOptional()
}
// A tool the app itself gave the models. `name` is the app's own name for
// it, and `nativeName` the vendor's.
const hostToolStartedSchema = z.object({
  ...toolStartedFields,
  kind: z.literal('host'),
  nativeName: z.string().min(1)
})
const vendorToolStartedSchema = z.object({
  ...toolStartedFields,
  kind: toolKindSchema
})
const toolStartedSchema = z.discriminatedUnion('kind', [
  hostToolStartedSchema,
  vendorToolStartedSchema
])

const toolOutputSchema = z.object({
  ...envelope,
  type: z.literal('tool.output'),
  toolCallId: z.string().min(1),
  text: z.string()
})

/**
 * The bodies a `tool.completed` can carry. This is the one list: the
 * merge in `toolBody` must name every key here, so a body added here
 * fails to compile until it is carried and merged.
 */
const toolBodySchema = z.object({
  changes: z.array(fileChangeSchema).exactOptional(),
  hits: z.array(searchHitSchema).exactOptional(),
  images: z.array(imageRefSchema).exactOptional(),
  resources: z.array(resourceSchema).exactOptional(),
  /** An MCP result's `structuredContent`, as the harness passed it. */
  structured: jsonValueSchema.exactOptional(),
  /** An MCP result's `_meta`, as the harness passed it. */
  resultMeta: jsonValueSchema.exactOptional(),
  /** The page the harness or the tool's MCP server declared for this call. */
  page: toolPageSchema.exactOptional()
})

export type ToolBody = z.infer<typeof toolBodySchema>

const toolCompletedFields = {
  ...envelope,
  type: z.literal('tool.completed'),
  toolCallId: z.string().min(1),
  output: z.string(),
  /** Subjects with control or format characters, or over 300 characters, are omitted at the session write boundary. */
  subject: z.string().min(1).exactOptional(),
  ...toolBodySchema.shape
}

const exitCodeField = z.number().int().exactOptional()

// `exitCode` is legal only when the tool finished or failed. A stop has
// no code: a later stopped completion drops one that was stored.
const toolFinishedSchema = z.object({
  ...toolCompletedFields,
  status: z.literal('completed'),
  exitCode: exitCodeField
})

const toolFailedSchema = z.object({
  ...toolCompletedFields,
  status: z.literal('failed'),
  exitCode: exitCodeField
})

const toolStoppedSchema = z.object({
  ...toolCompletedFields,
  status: z.literal('stopped')
})

const toolCompletedSchema = z.discriminatedUnion('status', [
  toolFinishedSchema,
  toolFailedSchema,
  toolStoppedSchema
])

const helperStartedSchema = z.object({
  ...envelope,
  helperId: z.string().min(1),
  type: z.literal('helper.started'),
  /** Names a tool call shown in the same turn, or is absent. */
  toolCallId: z.string().min(1).optional(),
  name: z.string().min(1).optional()
})

const helperCompletedSchema = z.object({
  ...envelope,
  helperId: z.string().min(1),
  type: z.literal('helper.completed'),
  outcome: z.enum(['completed', 'stopped', 'failed'])
})

/** One choice a question offers. Fields the harness gave no value for are absent. */
export const questionOptionSchema = z.object({
  label: z.string(),
  description: z.string().exactOptional(),
  /** Text the harness shows for this choice before it is picked (Claude's preview). */
  preview: z.string().exactOptional()
})

/**
 * One choice a question offers.
 *
 * @useDeclaredType
 */
export type QuestionOption = z.infer<typeof questionOptionSchema>

/**
 * One question of an ask. `id` is the harness's own id, or the question's
 * position ("1", "2", …) when the harness gives none; it is stable for the
 * ask and is what an answer is keyed by.
 */
export const askedQuestionSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  /** A short label, when the harness gives one. */
  header: z.string().exactOptional(),
  /** Empty: the question is answered with text only. */
  options: z.array(questionOptionSchema),
  /** More than one option may be picked. */
  multiSelect: z.boolean(),
  /** A typed answer is accepted. */
  allowsText: z.boolean(),
  /** The harness asks for the answer to be hidden. */
  secret: z.literal(true).exactOptional()
})

/**
 * One question of an ask.
 *
 * @useDeclaredType
 */
export type AskedQuestion = z.infer<typeof askedQuestionSchema>

/**
 * One ask: every question the harness asked in one go, in its order. It is
 * answered as a whole, by `questionId`.
 */
export const questionSchema = z.object({
  ...envelope,
  type: z.literal('question'),
  questionId: z.string().min(1),
  questions: z.tuple([askedQuestionSchema], askedQuestionSchema),
  /** The harness's original request, unchanged. */
  request: jsonValueSchema
})

/**
 * The agent asks one or more questions. Answer them together with
 * `answerQuestion()`.
 *
 * @useDeclaredType
 */
export type QuestionAsked = z.infer<typeof questionSchema>

/**
 * The answer to one question: labels of its options, a typed text, or both.
 * A question left out of `answers` is unanswered.
 */
export const questionAnswerSchema = z.union([
  z.object({
    options: z.tuple([z.string()], z.string()),
    text: z.string().exactOptional()
  }),
  z.object({ options: z.never().exactOptional(), text: z.string() })
])

/**
 * The answer to one question: labels of its options, typed text, or both.
 *
 * @useDeclaredType
 */
export type QuestionAnswer = z.infer<typeof questionAnswerSchema>

/** Answers keyed by `AskedQuestion.id`. */
export const questionAnswersSchema = z.record(
  z.string().min(1),
  questionAnswerSchema
)

/**
 * Answers keyed by `AskedQuestion.id`.
 *
 * @useDeclaredType
 */
export type QuestionAnswers = z.infer<typeof questionAnswersSchema>

const questionAnsweredFields = {
  ...envelope,
  type: z.literal('question.answered'),
  questionId: z.string().min(1),
  /** The consumer's `metadata` from the call that made this answer. */
  metadata: jsonObjectSchema.exactOptional()
}

const questionGivenSchema = z.object({
  ...questionAnsweredFields,
  /** What was given for each question, keyed by `AskedQuestion.id`. */
  answers: questionAnswersSchema,
  /** The answers as one readable text, derived by Hyper for display. */
  text: z.string(),
  outcome: z.undefined().exactOptional()
})

/** The ask was declined: no answer is coming, and none was given. */
const questionDeclinedSchema = z.object({
  ...questionAnsweredFields,
  answers: z.record(z.string(), z.never()),
  text: z.string(),
  outcome: z.literal('declined')
})

const questionAnsweredSchema = z.discriminatedUnion('outcome', [
  questionGivenSchema,
  questionDeclinedSchema
])

export type QuestionAnswered = z.infer<typeof questionAnsweredSchema>

const nonEmptyText = z.string().min(1)

const approvalSubjectSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('command'),
    command: nonEmptyText,
    cwd: nonEmptyText.optional()
  }),
  z.object({
    kind: z.literal('file-change'),
    paths: z.tuple([nonEmptyText], nonEmptyText)
  }),
  z.object({
    kind: z.literal('file-read'),
    paths: z.tuple([nonEmptyText], nonEmptyText)
  }),
  z.object({
    kind: z.literal('network'),
    host: nonEmptyText,
    url: nonEmptyText.optional(),
    command: nonEmptyText.optional()
  }),
  z.object({
    kind: z.literal('access'),
    description: nonEmptyText,
    paths: z.array(nonEmptyText).optional()
  }),
  z.object({
    kind: z.literal('mcp-tool'),
    tool: nonEmptyText,
    server: nonEmptyText.optional()
  }),
  // A harness asking whether to trust a folder's own setup. `gates` are the
  // harness's own names for what it holds back until trusted, as given.
  z.object({
    kind: z.literal('folder-trust'),
    folder: nonEmptyText,
    gates: z.array(nonEmptyText)
  }),
  z.object({ kind: z.literal('other'), title: nonEmptyText })
])

/**
 * What an approval is about, in a readable form.
 *
 * @useDeclaredType
 */
export type ApprovalSubject = z.infer<typeof approvalSubjectSchema>

/** Text shown as an approval target must have no control or format characters. */
export const hasUnreadableApprovalText = (value: string): boolean =>
  /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)

/** Commands may contain line breaks (`\n`) and tabs, but no other controls, formats, or line or paragraph separators. */
export const hasUnreadableApprovalCommand = (value: string): boolean =>
  /[^\P{Cc}\n\t]|[\p{Cf}\u2028\u2029]/u.test(value)

export const approvalCancelChoiceId = 'cancel'

const approvalChoiceBase = {
  id: nonEmptyText,
  origin: z.enum(['request', 'protocol', 'hyper']),
  unavailable: z.object({ reason: nonEmptyText }).optional()
}

// Only a decline takes a note: it is recorded with the decline.
const approvalDeclineBase = {
  ...approvalChoiceBase,
  effect: z.literal('decline'),
  /**
   * This choice can carry a note to the model: the harness's own reply for
   * it has a field the harness gives to the model. Absent: a note with this
   * choice is refused.
   */
  takesNote: z.literal(true).optional()
}

const approvalRememberedScope = {
  scope: z.enum(['session', 'saved', 'vendor']),
  remembers: nonEmptyText
}

const approvalChoiceShape = z.union([
  z.object({
    ...approvalChoiceBase,
    effect: z.literal('approve'),
    scope: z.literal('once')
  }),
  z.object({ ...approvalDeclineBase, scope: z.literal('once') }),
  z.object({
    ...approvalChoiceBase,
    effect: z.literal('approve'),
    ...approvalRememberedScope
  }),
  z.object({ ...approvalDeclineBase, ...approvalRememberedScope }),
  z.object({
    ...approvalChoiceBase,
    effect: z.literal('cancel'),
    scope: z.literal('once')
  })
])

type NoNote<Choice> = Choice extends { effect: 'decline' }
  ? Choice
  : Choice & { takesNote?: never }

/**
 * An approve or cancel choice cannot be written with `takesNote`, also when
 * built by spread. Reading is lenient: a stray `takesNote` on one is dropped,
 * so a request never fails to parse over it.
 */
export type ApprovalChoice = NoNote<z.infer<typeof approvalChoiceShape>>

const approvalChoiceSchema: z.ZodType<ApprovalChoice> = approvalChoiceShape

const unreadableSubject = (subject: ApprovalSubject): boolean => {
  switch (subject.kind) {
    case 'command': {
      const fields = {
        command: subject.command,
        cwd: subject.cwd
      } satisfies Record<
        Exclude<keyof typeof subject, 'kind'>,
        string | undefined
      >
      return (
        hasUnreadableApprovalCommand(fields.command) ||
        (fields.cwd !== undefined && hasUnreadableApprovalText(fields.cwd))
      )
    }
    case 'file-change':
    case 'file-read': {
      const fields = { paths: subject.paths } satisfies Record<
        Exclude<keyof typeof subject, 'kind'>,
        readonly string[]
      >
      return fields.paths.some(hasUnreadableApprovalText)
    }
    case 'network': {
      const fields = {
        host: subject.host,
        url: subject.url,
        command: subject.command
      } satisfies Record<
        Exclude<keyof typeof subject, 'kind'>,
        string | undefined
      >
      return (
        hasUnreadableApprovalText(fields.host) ||
        (fields.url !== undefined && hasUnreadableApprovalText(fields.url)) ||
        (fields.command !== undefined &&
          hasUnreadableApprovalCommand(fields.command))
      )
    }
    case 'access': {
      const fields = {
        description: subject.description,
        paths: subject.paths
      } satisfies Record<
        Exclude<keyof typeof subject, 'kind'>,
        string | readonly string[] | undefined
      >
      return (
        hasUnreadableApprovalText(fields.description) ||
        (fields.paths?.some(hasUnreadableApprovalText) ?? false)
      )
    }
    case 'mcp-tool': {
      const fields = {
        tool: subject.tool,
        server: subject.server
      } satisfies Record<
        Exclude<keyof typeof subject, 'kind'>,
        string | undefined
      >
      return (
        hasUnreadableApprovalText(fields.tool) ||
        (fields.server !== undefined &&
          hasUnreadableApprovalText(fields.server))
      )
    }
    case 'folder-trust': {
      const fields = {
        folder: subject.folder,
        gates: subject.gates
      } satisfies Record<
        Exclude<keyof typeof subject, 'kind'>,
        string | readonly string[]
      >
      return (
        hasUnreadableApprovalText(fields.folder) ||
        fields.gates.some(hasUnreadableApprovalText)
      )
    }
    case 'other': {
      const fields = { title: subject.title } satisfies Record<
        Exclude<keyof typeof subject, 'kind'>,
        string
      >
      return hasUnreadableApprovalText(fields.title)
    }
    default:
      return unreachable(subject)
  }
}

/**
 * Whether any text an approval request shows as its target or its choices
 * holds a character that can't be shown reliably: every subject field, then
 * each choice's `id`, `remembers`, and unavailable reason. Such a request is
 * never shown. The request `reason` is not part of it: an unreadable reason
 * is dropped instead.
 */
export const unreadableApprovalRequest = (
  request: {
    readonly [K in 'subject' | 'choices']: Readonly<ApprovalRequested[K]>
  }
): boolean =>
  unreadableSubject(request.subject) ||
  request.choices.some(
    choice =>
      hasUnreadableApprovalText(choice.id) ||
      (choice.scope !== 'once' &&
        hasUnreadableApprovalCommand(choice.remembers)) ||
      (choice.unavailable !== undefined &&
        hasUnreadableApprovalText(choice.unavailable.reason))
  )

export const approvalRequestedSchema = z
  .object({
    ...envelope,
    type: z.literal('approval.requested'),
    approvalId: nonEmptyText,
    toolCallId: nonEmptyText.optional(),
    request: jsonValueSchema.optional(),
    subject: approvalSubjectSchema,
    reason: nonEmptyText.optional(),
    choices: z.array(approvalChoiceSchema),
    /**
     * `false`: the harness carries on without the answer. Such an approval
     * does not make the session wait, does not hold queued messages, and
     * does not close at a turn boundary; it closes when answered or when the
     * agent ends. Absent: the harness waits, as for every other approval.
     */
    blocking: z.literal(false).optional()
  })
  .superRefine((event, ctx) => {
    const ids = event.choices.map(choice => choice.id)
    const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
    if (duplicate !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['choices'],
        message: `Choice id "${duplicate}" is repeated.`,
        input: event.choices
      })
    }
  })

/**
 * The agent asks for permission. Answer with `answerApproval()` and the id
 * of one of `choices`. `request` is the harness's original request.
 *
 * @useDeclaredType
 */
export type ApprovalRequested = z.infer<typeof approvalRequestedSchema>

/** How an approval closed: the one list the event, the answer and the wire share. */
export const approvalOutcomeSchema = z.enum([
  'approved',
  'declined',
  'responded',
  'cancelled',
  'disconnected',
  'withdrawn',
  'unknown'
])

const approvalResolvedFields = {
  ...envelope,
  type: z.literal('approval.resolved'),
  approvalId: nonEmptyText
}

const approvalApprovedSchema = z.object({
  ...approvalResolvedFields,
  outcome: z.literal(approvalOutcomeSchema.enum.approved),
  choiceId: nonEmptyText
})

const approvalDeclinedSchema = z.object({
  ...approvalResolvedFields,
  outcome: z.literal(approvalOutcomeSchema.enum.declined),
  choiceId: nonEmptyText,
  /** The note sent to the model with the decline, as given. */
  note: nonEmptyText.optional()
})

// One `cancelled` arm: a discriminated union cannot repeat `outcome`.
// `by: 'choice'` requires `choiceId`; stop and turn-end reject one.
const approvalCancelledSchema = z
  .object({
    ...approvalResolvedFields,
    outcome: z.literal(approvalOutcomeSchema.enum.cancelled),
    by: z.enum(['choice', 'stop', 'turn-end']),
    choiceId: nonEmptyText.optional()
  })
  .superRefine((event, ctx) => {
    if (event.by === 'choice' && event.choiceId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['choiceId'],
        message: 'A cancel by choice names its choice.',
        input: event
      })
    }
    if (event.by !== 'choice' && event.choiceId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['choiceId'],
        message: 'A cancel by stop or turn-end carries no choice.',
        input: event.choiceId
      })
    }
  })

const approvalRespondedSchema = z.object({
  ...approvalResolvedFields,
  outcome: z.literal(approvalOutcomeSchema.enum.responded)
})

const approvalUnknownSchema = z
  .object({
    ...approvalResolvedFields,
    outcome: z.literal(approvalOutcomeSchema.enum.unknown),
    choiceId: nonEmptyText.optional(),
    responseGiven: z.literal(true).optional()
  })
  .refine(
    event =>
      (event.choiceId === undefined) !== (event.responseGiven === undefined),
    {
      message: 'An unknown answer names its choice or records a response.'
    }
  )

const approvalDisconnectedSchema = z
  .object({
    ...approvalResolvedFields,
    outcome: z.literal(approvalOutcomeSchema.enum.disconnected)
  })
  .strict()

const approvalWithdrawnSchema = z
  .object({
    ...approvalResolvedFields,
    outcome: z.literal(approvalOutcomeSchema.enum.withdrawn)
  })
  .strict()

const approvalResolvedSchema = z.discriminatedUnion('outcome', [
  approvalApprovedSchema,
  approvalDeclinedSchema,
  approvalRespondedSchema,
  approvalCancelledSchema,
  approvalUnknownSchema,
  approvalDisconnectedSchema,
  approvalWithdrawnSchema
])

/**
 * An approval closed, and how.
 *
 * @useDeclaredType
 */
export type ApprovalResolved = z.infer<typeof approvalResolvedSchema>

const errorFields = {
  ...envelope,
  type: z.literal('error'),
  message: z.string().min(1),
  failure: failureDataSchema.exactOptional()
}

const errorSchema = z.object({ ...errorFields, retrying: z.boolean() }).strict()

// Reads stay as lenient as the format has ever been.
const errorEntrySchema = z.object({
  ...errorFields,
  failure: failureDataSchema
    .extend({ kind: failureKindSchema.catch('other') })
    .optional(),
  retrying: z.boolean()
})

// A plain word to the user, about the session rather than a turn. It
// changes no state and is never a failure. `kind` is Hyper's word,
// `vendorKind` the harness's own (its kind or update name). `errors` is the
// harness's list of what went wrong, one string each, unchanged. Each is
// absent when not given.
// An older reader refuses a `kind` it does not know but ignores a new field,
// so new facts go in optional fields.
// One server as the harness reported it. `name` and `status` are the fields
// Hyper knows, and either may be absent or any JSON value, including null.
// Every other field stays. A non-object is not a server.
const mcpServerStatusSchema = z
  .object({
    name: jsonValueSchema.optional(),
    status: jsonValueSchema.optional()
  })
  .catchall(jsonValueSchema)

export type McpServerStatus = z.infer<typeof mcpServerStatusSchema>

const noticeSchema = z.object({
  ...envelope,
  type: z.literal('notice'),
  kind: z
    .enum(['turn-summary', 'conversation-summary', 'goal-not-met'])
    .optional(),
  vendorKind: z.string().exactOptional(),
  errors: z.array(z.string()).exactOptional(),
  mcpServers: z.array(mcpServerStatusSchema).exactOptional(),
  message: z.string().min(1)
})

/**
 * A goal: a standing objective the harness keeps working toward until it
 * judges it met. `status` is Hyper's word, `vendorStatus` the harness's own:
 * `active` it is pursued, `paused` someone asked it not to be, `halted` the
 * harness stopped pursuing it by itself (a budget, a limit, a block),
 * `complete` the harness judges it met. A field the harness did not give
 * is absent; `raw` is the harness's goal, unchanged.
 */
export const goalSchema = z.object({
  objective: z.string(),
  status: z.enum(['active', 'paused', 'halted', 'complete']),
  vendorStatus: z.string(),
  tokenBudget: z.number().nonnegative().exactOptional(),
  tokensUsed: z.number().nonnegative().exactOptional(),
  secondsUsed: z.number().nonnegative().exactOptional(),
  raw: jsonValueSchema
})

/**
 * A standing objective the harness keeps working toward.
 *
 * @useDeclaredType
 */
export type Goal = z.infer<typeof goalSchema>

/**
 * The harness reported its goal: one event per report, none invented.
 * `turnId` is the turn the report belongs to, null when there is none.
 */
const goalUpdatedSchema = z.object({
  ...envelope,
  turnId: z.string().min(1).nullable(),
  type: z.literal('goal.updated'),
  goal: goalSchema
})

/** The harness reported that the session has no goal any more. */
const goalClearedSchema = z.object({
  ...envelope,
  type: z.literal('goal.cleared')
})

/**
 * The harness's own diff of what one turn changed so far: its text,
 * unchanged, in git's unified diff format. A later `turn.diff` for the
 * same `turnId` replaces the earlier one and is never added to it; the
 * last one is the turn's diff. It is what the harness reported, not proof
 * of what changed on disk, and a turn without one may still have changed
 * files. Hyper never builds one itself.
 */
const turnDiffSchema = z.object({
  ...envelope,
  type: z.literal('turn.diff'),
  turnId: z.string().min(1),
  diff: z.string()
})

const diagnosticUnmappedSchema = z.object({
  ...envelope,
  type: z.literal('diagnostic.unmapped'),
  method: z.string().min(1)
})

const tokenCountSchema = z.number().int().nonnegative().nullable()

/**
 * Token counts for one turn. A count the vendor did not send is null,
 * and null is unknown, not zero. Hyper does not estimate a count.
 * `input` includes cached tokens: `cachedRead` and `cacheCreation` are
 * parts of it, not extra. `cacheCreationExtended` is a part of
 * `cacheCreation`, not extra. `reasoning` is a part of `output`, not
 * extra.
 * `total` is every token the vendor counted for the turn: the input side
 * (uncached input, cache reads and cache writes, which is `input`) plus the
 * output side (output including reasoning, which is `output`). It is the
 * vendor's own total when that already means this; otherwise the provider
 * adds the vendor's own counts. It is null only when a count it needs is
 * missing, never a partial sum. It counts tokens, not a bill: cost stays in
 * `cost`.
 */
export const usageTokensSchema = z.object({
  /** Includes cached tokens. */
  input: tokenCountSchema,
  cachedRead: tokenCountSchema,
  /** Total cache writes, both tiers. */
  cacheCreation: tokenCountSchema,
  /**
   * The part of `cacheCreation` written at the vendor's longer cache
   * tier (Claude's 1-hour write, OpenAI's extended 12-hour write). A
   * provider that cannot tell the tiers apart omits it, and the
   * standard write rate applies. That is a known issue. Never guess
   * the split.
   */
  cacheCreationExtended: tokenCountSchema.optional(),
  /** Includes reasoning tokens. */
  output: tokenCountSchema,
  /** A part of `output`. */
  reasoning: tokenCountSchema,
  total: tokenCountSchema
})

export type UsageTokens = z.infer<typeof usageTokensSchema>

/** One model's share of a turn, an entry of the usage event's `byModel`. */
export type UsageModelShare = z.infer<typeof usageByModelEntrySchema>

/**
 * The last model call's context. Never a turn sum or a session sum.
 *
 * `used` is that call's input, cache included, plus its output.
 * `limit` is the context window reported for the model that answered.
 * It is null when the harness does not report a window.
 */
export const usageContextSchema = z.object({
  used: tokenCountSchema,
  limit: tokenCountSchema
})

export type UsageContext = z.infer<typeof usageContextSchema>
const sessionSelectionSchema = z.object({
  ...envelope,
  type: z.literal('session.selection'),
  harnessOptions: harnessOptionsSchema.optional(),
  model: z.string().min(1),
  /** The model's name, filled by Hyper from the provider's mapping. */
  modelName: namedModelSchema.optional(),
  settings: settingsSchema,
  contextWindow: contextWindowSchema,
  previousContext: usageContextSchema.nullable()
})

const usageCostSchema = z
  .object({
    usd: z.number().finite().nonnegative(),
    source: z.enum(['vendor', 'estimate'])
  })
  .nullable()

const usageByModelEntrySchema = z.object({
  model: z.string().min(1),
  /** The model's name, filled by Hyper from the provider's mapping. */
  name: namedModelSchema.optional(),
  tokens: usageTokensSchema,
  cost: usageCostSchema
})

const missingOrZero = (count: number | null | undefined): boolean =>
  count === null || count === undefined || count === 0

const tokenCountsEmpty = (tokens: UsageTokens): boolean =>
  Object.values({
    input: tokens.input,
    cachedRead: tokens.cachedRead,
    cacheCreation: tokens.cacheCreation,
    cacheCreationExtended: tokens.cacheCreationExtended,
    output: tokens.output,
    reasoning: tokens.reasoning,
    total: tokens.total
  } satisfies Record<keyof UsageTokens, number | null | undefined>).every(
    missingOrZero
  )

/**
 * Producer rule, not a reader rule. Usage is empty only when every
 * token count is null or 0 and there is no cost (`cost` null, or
 * `usd` 0). One non-zero count, or a non-zero `usd`, keeps the turn,
 * so a cost-only turn emits a usage event. Every producer calls this.
 * The log schema does not: a reader must not call a line corrupt
 * because a producer broke the rule.
 */
export const isUsageEmpty = (usage: {
  tokens: UsageTokens
  cost: { usd: number } | null
}): boolean =>
  tokenCountsEmpty(usage.tokens) &&
  (usage.cost === null || usage.cost.usd === 0)

/**
 * One turn's usage. `turnId` is required. A later `usage` for the same
 * `turnId` replaces the earlier one and is never added to it.
 *
 * `tokens` and `cost` are this turn's numbers, from frames received
 * during the turn. Nothing about usage is kept for the next turn. A
 * value that cannot be known from those frames is null.
 *
 * This schema checks shape only. Producers call `isUsageEmpty` and emit
 * no usage event when it is true. A turn with no usage event counts in
 * the summary's `turnsWithoutUsage` as unknown, not as free. An all-zero
 * line already on disk still parses.
 *
 * Helper and subagent models count only where that per-turn frame
 * already includes them. Grok's `turn_completed.usage` does (`modelUsage`
 * and `costUsdTicks` include the child sessions), so the child is not
 * added again. A frame that leaves them out is a known gap.
 *
 * `model` is the model that answered, after any reroute.
 *
 * `byModel` is set only when this turn's requests were served by more
 * than one model. Each entry is that model's share of this turn. Absent
 * means one model. See the field.
 *
 * `tokens` are the vendor's counts. Hyper never estimates a token count.
 * Vendor versus estimate is `cost.source`, not a token field.
 *
 * `cost` is null when this turn has no dollar figure. `cost.usd` is an
 * API list-price equivalent. It is never the amount a subscription user
 * owes. `cost.source` is `vendor` when the vendor reported the figure
 * and `estimate` when Hyper priced the turn. Hyper estimates cost only,
 * never a token count.
 */
export const usageEventSchema = z.object({
  ...envelope,
  type: z.literal('usage'),
  turnId: z.string().min(1),
  model: z.string().min(1).nullable(),
  /** `model`'s name, filled by Hyper from the provider's mapping. */
  modelName: namedModelSchema.nullable().optional(),
  tokens: usageTokensSchema,
  cost: usageCostSchema,
  context: usageContextSchema,
  /**
   * Filled only when this turn's requests were served by more than one
   * model. Each entry is that model's share of this turn, from frames
   * received during the turn. Nothing about a share is kept for the next
   * turn. Entries sum to this turn's `tokens` and `cost` where both are
   * known. `model` stays the model that answered. Absent means one model,
   * the same as a turn with no breakdown. A cumulative ledger is not a
   * source: Claude's `modelUsage` covers the conversation, so it is not
   * copied here.
   */
  byModel: z.array(usageByModelEntrySchema).min(1).optional()
})

const summaryUsageSchema = z.object({
  provider: identifierSchema,
  records: z
    .array(
      usageEventSchema.pick({
        model: true,
        modelName: true,
        tokens: true,
        cost: true,
        byModel: true
      })
    )
    .min(1)
})
export type SummaryUsage = z.infer<typeof summaryUsageSchema>

/**
 * Account limits as the vendor reports them. A `limits` event, and
 * `planLimits()`, is the provider's full current snapshot. A provider
 * merges a partial vendor push into its last snapshot before emitting.
 * `windows` lists limits Hyper understood; an empty list does not prove there
 * are none. `raw` holds the provider's full answer when it is available.
 * A window the push does not replace keeps its own `fetchedAt`.
 *
 * `windows[].name` and `windows[].status` are the vendor's own words,
 * for example `primary`, `secondary`, `five_hour`, `seven_day`,
 * `credits`. `label` is the provider's name for the window, when it knows
 * what the window counts. A window without a label is named by its consumer.
 *
 * `usedPercent` is percentage points, where 100 is the whole window.
 * Claude reports `utilization` on a 0–1 scale, and that value is
 * multiplied by 100 before it is stored. The number may exceed 100.
 * Readers do not cap it. It is null when the vendor did not send one.
 * `resetsAt` is epoch milliseconds. `windowUsedPercent` returns the last
 * reported percent, including after the reset time; null remains unknown.
 *
 * `fetchedAt` is when that window's numbers were read, epoch
 * milliseconds. It is not the event's `at`, which is when Hyper wrote
 * the event.
 */
/** A limit window's name, from the provider that counts it. */
export const accountLimitLabelSchema = z.object({
  text: z.string().min(1)
})

export type AccountLimitLabel = z.infer<typeof accountLimitLabelSchema>

export const accountLimitWindowSchema = z.object({
  name: z.string().min(1),
  label: accountLimitLabelSchema.nullable().default(null),
  /** The model a per-model window limits; absent for a plan-wide window. */
  model: namedModelSchema.nullable().default(null),
  usedPercent: z.number().finite().min(0).nullable(),
  resetsAt: instantSchema.nullable(),
  windowMinutes: z.number().int().nonnegative().nullable(),
  status: z.string().min(1).nullable(),
  fetchedAt: instantSchema
})

/**
 * One limit of a plan and how much of it is used.
 *
 * @useDeclaredType
 */
export type AccountLimitWindow = z.infer<typeof accountLimitWindowSchema>

export const accountCreditsSchema = z.object({
  available: z.boolean().nullable(),
  unlimited: z.boolean().nullable(),
  balance: z.string().nullable(),
  // When the provider last sent any credit value; individual values may be older.
  fetchedAt: instantSchema.nullable()
})

export const accountLimitsSchema = z.object({
  plan: z.string().min(1).nullable(),
  windows: z.array(accountLimitWindowSchema),
  credits: accountCreditsSchema.nullable().default(null),
  raw: jsonValueSchema.nullable().default(null)
})

/**
 * An account's plan limits, as the vendor reports them.
 *
 * @useDeclaredType
 */
export type AccountLimits = z.infer<typeof accountLimitsSchema>

/** The `limits` event: an `AccountLimits` body on the standard envelope. */
export const limitsEventSchema = z.object({
  ...envelope,
  type: z.literal('limits'),
  plan: accountLimitsSchema.shape.plan,
  windows: accountLimitsSchema.shape.windows,
  credits: accountLimitsSchema.shape.credits
})

export const rawEntrySchema = z.object({
  ...envelope,
  type: z.literal('raw'),
  /** A vendor-neutral name for the frame, set by the provider that wrote it. */
  label: z.string().min(1).optional(),
  frame: jsonValueSchema,
  /** Why Hyper could not read this entry from saved history. */
  issue: z.string().min(1).optional()
})

/**
 * The route a send took. A handed-over prompt was written; started means
 * the harness has also shown that the turn began.
 */
export const sendRouteSchema = z.enum([
  'queued',
  'answered',
  'steered',
  'handed-over',
  'started'
])

/**
 * What is known about a message when `send()` returns.
 *
 * @useDeclaredType
 */
export type SendRoute = z.infer<typeof sendRouteSchema>

/** Whether a stop interrupted an open turn, or found none. */
export const stopResultSchema = z.enum(['stopped', 'idle'])

/**
 * Whether `stop()` interrupted a turn, or found none.
 *
 * @useDeclaredType
 */
export type StopResult = z.infer<typeof stopResultSchema>

/**
 * What is known when continueTurn resolves: the continue was written
 * (`handed-over`), or the harness has also shown that the new turn began.
 */
export const continueTurnResultSchema = z.enum(['handed-over', 'started'])

/**
 * What is known when `continueTurn()` resolves.
 *
 * @useDeclaredType
 */
export type ContinueTurnResult = z.infer<typeof continueTurnResultSchema>

/** Whether releaseQueue cleared a held queue, or found none. */
export const releaseQueueResultSchema = z.enum(['released', 'idle'])

/**
 * Whether `releaseQueue()` released held messages, or found none.
 *
 * @useDeclaredType
 */
export type ReleaseQueueResult = z.infer<typeof releaseQueueResultSchema>

/**
 * What `answerQuestion()` and `declineQuestion()` return: the answer reached
 * the harness, or the ask was declined and has closed.
 */
export const answerResultSchema = z.object({
  outcome: z.enum(['answered', 'declined'])
})

/**
 * What `answerQuestion()` and `declineQuestion()` return.
 *
 * @useDeclaredType
 */
export type AnswerResult = z.infer<typeof answerResultSchema>

/** How one `compact()` ended, as its `compaction.finished` says. */
export const compactResultSchema = z.object({
  outcome: z.enum(['completed', 'failed', 'cancelled', 'interrupted']),
  /** The attempt's events, or null when the harness started no compaction. */
  attemptId: identifierSchema.nullable(),
  turnId: z.string().min(1).nullable(),
  /** The harness's own words on a failure. */
  message: z.string().nullable()
})

/**
 * How one `compact()` ended.
 *
 * @useDeclaredType
 */
export type CompactResult = z.infer<typeof compactResultSchema>
/** What `compact()` takes. */
export type CompactInput = {
  sessionId: string
  /** What to keep or focus on, passed to the harness as given. */
  instructions?: string
  commandId?: string
}

/**
 * What a goal call returns once the harness has taken it: the goal the
 * harness answered with (null when it answers with none, or when the
 * request is a typed command, whose goal arrives as events), and the turn
 * the request ran as, where it is one.
 */
export const goalResultSchema = z.object({
  goal: goalSchema.nullable(),
  turnId: z.string().min(1).nullable()
})

/**
 * What a goal call returns once the harness has taken it.
 *
 * @useDeclaredType
 */
export type GoalResult = z.infer<typeof goalResultSchema>

/** A goal call, as the command log and the provider carry it. */
export const goalActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('set'),
    objective: z.string().min(1),
    tokenBudget: z.number().exactOptional()
  }),
  z.object({ action: z.literal('pause') }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('clear') })
])

/**
 * A goal call, as a provider receives it.
 *
 * @useDeclaredType
 */
export type GoalAction = z.infer<typeof goalActionSchema>

/** What a command that was done returned: a send's route, a stop's result. */
export const approvalAnswerSchema = z.object({
  outcome: approvalOutcomeSchema,
  result: z.enum([
    'answered',
    'cancelled',
    'disconnected',
    'withdrawn',
    'unknown'
  ])
})

/**
 * What `summarize` returns. Also the settled `summarize` command's result,
 * so a repeat can hand back the first one, including its `compactionId`.
 */
export const summarizeResultSchema = sessionCompactedSchema
  .pick({
    compactionId: true,
    direction: true,
    pivotTurn: true,
    collapsedTurns: true,
    collapsedTurnIds: true,
    collapsedEventIds: true,
    summary: true,
    composedText: true,
    userMessages: true,
    filesChanged: true,
    transcriptPath: true,
    nativePrefix: true
  })
  .extend({ bindingId: identifierSchema })

/**
 * What `summarize()` returns.
 *
 * @useDeclaredType
 */
export type SummarizeResult = z.infer<typeof summarizeResultSchema>

/** What `restoreTo` returns, and the settled `restore` command's result. */
export const restoreResultSchema = sessionRestoredSchema
  .pick({
    restorationId: true,
    pivotTurn: true,
    keptTurnIds: true,
    discardedTurns: true,
    discardedTurnIds: true,
    discardedEventIds: true,
    restoredMessageText: true,
    nativePrefix: true
  })
  .extend({ bindingId: identifierSchema })

/**
 * What `restoreTo()` returns.
 *
 * @useDeclaredType
 */
export type RestoreResult = z.infer<typeof restoreResultSchema>

/**
 * `full` hands over every turn, to a binding that saw none; `delta` only
 * the turns an earlier binding on the destination missed.
 */
export const handoffModeSchema = z.enum(['full', 'delta'])

/** The window of turns a handoff covers, first to last. */
export const handoffTurnsSchema = z.object({
  first: TurnId.schema.nullable(),
  last: TurnId.schema.nullable()
})

/**
 * The facts a built handoff carries, given back on a switch all together
 * or not at all.
 */
export const handoffBuiltSchema = z.object({
  mode: handoffModeSchema,
  /** The window of turns the handoff covers, first to last. */
  turns: handoffTurnsSchema,
  /** The turns the handoff text carries, by display id. */
  included: z.array(TurnId.schema),
  /** What the handoff text left out: whole turns, or the parts it cut. */
  omitted: z.array(TurnId.refSchema)
})

/** How much a handoff may take, and how its size is estimated. */
export const handoffOptionsSchema = z.object({
  budgetTokens: z.number().int().nonnegative(),
  reserveShare: z.number().min(0).lt(1),
  charsPerToken: z.number().positive(),
  startShare: z.number().min(0).max(1),
  youChars: z.number().int().nonnegative(),
  agentChars: z.number().int().nonnegative(),
  /** The most changed files one turn's tool line names. */
  toolFiles: z.number().int().nonnegative(),
  /** The most characters those file names take, separators included. */
  toolChars: z.number().int().nonnegative()
})

/**
 * Whether the switch's handoff reached the new provider. The switch itself
 * is done either way: `pending` means the session is on the new provider
 * and its handoff goes out before the next message, which tries again.
 * `failure` is why this try did not deliver it.
 */
export const handoffDeliverySchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('delivered') }),
  z.object({ state: z.literal('pending'), failure: z.string() })
])

/**
 * What `switchSession` returns, and the settled `switch` command's result.
 * `selection` here is the stored shape; the caller brands it again.
 */
export const switchResultSchema = z.object({
  bindingId: identifierSchema,
  resumed: z.boolean(),
  mode: handoffModeSchema,
  selection: resolvedSelectionSchema,
  delivery: handoffDeliverySchema
})

export type StoredSwitchResult = z.infer<typeof switchResultSchema>

const commandFields = {
  ...envelope,
  type: z.literal('command'),
  commandId: identifierSchema
}

/**
 * The turn or message a summarize or restore works from: the call's `at`.
 * A command's history entry names it `target`, not `at`: the envelope's `at`
 * is when the line was written.
 */
export const commandTargetSchema = z.union([
  z.object({ turnId: TurnId.schema }),
  z.object({ messageId: z.string().min(1) })
])

const commandPromptSchema = z.object({
  system: z.string().optional(),
  template: z.string().optional()
})

const commandSummarizerSchema = z.union([
  z.object({ hook: z.literal(true) }),
  z.object({
    provider: identifierSchema.optional(),
    model: z.string().min(1).optional(),
    settings: settingsSchema.optional()
  })
])

// The options as the caller gave them. Only the names come from
// `handoffOptionsSchema`: the switch checks the ranges itself.
const givenHandoffOptionsSchema = z.object(
  mapValues(handoffOptionsSchema.shape, () => z.number().optional())
)

/**
 * What each long command is asked to do: the input its digest is taken
 * over. Session history keeps only that digest, never the input itself, so a
 * handoff or a written summary is not stored twice.
 */
const commandRequestSchemas = {
  summarize: z.object({
    direction: z.enum(['up', 'down']),
    target: commandTargetSchema,
    summary: z.string().optional(),
    instructions: z.string().optional(),
    includeUserMessages: z.boolean().optional(),
    writeTranscriptFile: z.boolean().optional(),
    prompt: commandPromptSchema.optional(),
    summarizer: commandSummarizerSchema.optional()
  }),
  restore: z.object({
    target: commandTargetSchema,
    handoff: z.string().optional()
  }),
  switch: z.object({
    harnessOptions: harnessOptionsSchema.optional(),
    provider: identifierSchema,
    model: z.string().min(1),
    settings: settingsSchema.optional(),
    handoff: z.string(),
    fullHandoff: z.string().optional(),
    throughEventId: identifierSchema,
    /**
     * The facts `handoff` returned with the text, all together. A mode or
     * turn window that differs from Hyper's own means it is stale. Absent
     * when the caller wrote its own text: the switch then records nothing
     * about which turns the text carries.
     */
    built: handoffBuiltSchema.optional(),
    /** The options the handoff was built with; its size is checked by them. */
    options: givenHandoffOptionsSchema.optional()
  })
}

/** The commands whose intent is compared by digest of its whole input. */
export const digestCommandKinds = listify(commandRequestSchemas, kind => kind)

export type DigestCommandKind = keyof typeof commandRequestSchemas

/** What one long command is asked to do, as its digest reads it. */
export type CommandRequestData = {
  [Command in DigestCommandKind]: z.infer<
    (typeof commandRequestSchemas)[Command]
  >
}

// A long command's intent: the SHA-256 digest of its canonical request.
const digestIntentSchema = <const Command extends DigestCommandKind>(
  command: Command
) =>
  z.object({
    ...commandFields,
    state: z.literal('intent'),
    command: z.literal(command),
    digest: z.string().regex(/^[0-9a-f]{64}$/)
  })

/**
 * Why a command failed, when Hyper said why: the `HyperFailure`'s reason,
 * message and refusal. A repeat with the same id fails
 * the same way.
 */
const commandFailureSchema = failureDataSchema.extend({
  kind: failureKindSchema.catch('other'),
  refusal: hyperRefusalSchema.optional().catch(undefined),
  cause: jsonValueSchema.optional()
})

export type CommandFailure = z.infer<typeof commandFailureSchema>

// A settled entry of one command kind, one shape per way it ended. A done
// entry has no `outcome`, as every Hyper wrote it, and carries that kind's
// own result; a line that carries none reads as a result that is missing.
// A failed one can carry Hyper's failure. An unknown one carries neither.
const settledCommandSchema = <
  const Command extends string,
  Result extends z.ZodType
>(
  command: Command,
  result: Result
) => {
  const settled = {
    ...commandFields,
    state: z.literal('settled'),
    command: z.literal(command)
  }
  return z.discriminatedUnion('outcome', [
    z.object({
      ...settled,
      outcome: z.undefined().optional(),
      result: result.optional()
    }),
    z.object({
      ...settled,
      outcome: z.literal('failed'),
      failure: commandFailureSchema.optional()
    }),
    z.object({ ...settled, outcome: z.literal('unknown') })
  ])
}

// A done summarize or restore records only which compaction or restoration
// it made: the session.compacted or session.restored entry with that id
// carries the rest, and a repeat reads the result back from it.
const summarizeSettledSchema = z.object({ compactionId: identifierSchema })
const restoreSettledSchema = z.object({ restorationId: identifierSchema })

// The intent owns the request: a send carries its text, a stop has none,
// an approve carries the approval and the choice. A summarize, restore or
// switch carries only the digest of its input. A settled entry only closes
// the intent with the same command id. It carries the `result` its command
// kind records when it was done, and otherwise says how it ended:
// `failed`, with Hyper's reason when there was one, or `unknown` when a
// restart closed it.
const commandEntrySchema = z.discriminatedUnion('state', [
  z.discriminatedUnion('command', [
    z.object({
      ...commandFields,
      state: z.literal('intent'),
      command: z.literal('send'),
      text: z.string(),
      images: z.array(imageInputSchema).exactOptional(),
      metadata: jsonObjectSchema.exactOptional(),
      kind: writtenKindSchema.exactOptional(),
      /** The queued path was taken. */
      queue: z.boolean().exactOptional()
    }),
    z.object({
      ...commandFields,
      state: z.literal('intent'),
      command: z.literal('stop')
    }),
    z.object({
      ...commandFields,
      state: z.literal('intent'),
      command: z.literal('release-queue')
    }),
    z.object({
      ...commandFields,
      state: z.literal('intent'),
      command: z.literal('continue')
    }),
    z.object({
      ...commandFields,
      state: z.literal('intent'),
      command: z.literal('goal'),
      goal: goalActionSchema
    }),
    z
      .object({
        ...commandFields,
        state: z.literal('intent'),
        command: z.literal('approve'),
        approvalId: z.string().min(1),
        choiceId: z.string().min(1).optional(),
        note: z.string().min(1).optional(),
        response: jsonValueSchema.optional()
      })
      .refine(
        event =>
          (event.choiceId === undefined) !== (event.response === undefined),
        {
          message: 'An approval intent carries one choice or response.'
        }
      )
      .refine(
        event => event.note === undefined || event.choiceId !== undefined,
        {
          message: 'A note goes with a choice.'
        }
      ),
    z.object({
      ...commandFields,
      state: z.literal('intent'),
      command: z.literal('answer'),
      questionId: z.string().min(1),
      answers: questionAnswersSchema,
      metadata: jsonObjectSchema.exactOptional()
    }),
    z.object({
      ...commandFields,
      state: z.literal('intent'),
      command: z.literal('decline'),
      questionId: z.string().min(1),
      metadata: jsonObjectSchema.exactOptional()
    }),
    digestIntentSchema('summarize'),
    digestIntentSchema('restore'),
    digestIntentSchema('switch')
  ]),
  z.discriminatedUnion('command', [
    settledCommandSchema('stop', stopResultSchema),
    settledCommandSchema('release-queue', releaseQueueResultSchema),
    settledCommandSchema('continue', continueTurnResultSchema),
    settledCommandSchema('goal', goalResultSchema),
    settledCommandSchema('send', sendRouteSchema),
    settledCommandSchema('approve', approvalAnswerSchema),
    settledCommandSchema('answer', answerResultSchema),
    settledCommandSchema('decline', answerResultSchema),
    settledCommandSchema('summarize', summarizeSettledSchema),
    settledCommandSchema('restore', restoreSettledSchema),
    settledCommandSchema('switch', switchResultSchema)
  ])
])

export type CommandEntry = z.infer<typeof commandEntrySchema>

export type CommandKind = CommandEntry['command']

type SettledCommandEntry = Extract<CommandEntry, { state: 'settled' }>

/**
 * What each command kind's settled entry records when it was done. For a
 * summarize or restore that is the id the full result is read back by.
 */
export type CommandResults = {
  [Command in CommandKind]: NonNullable<
    Extract<
      SettledCommandEntry,
      { command: Command; outcome?: undefined }
    >['result']
  >
}

/**
 * A settled command's kind and, when it was done, its result. The kind
 * alone says which result it is; a settled entry is one.
 */
export type SettledCommand<Command extends CommandKind = CommandKind> = {
  [Kind in Command]: {
    command: Kind
    result?: CommandResults[Kind] | undefined
  }
}[Command]

// Hyper's own note, never shown to readers: a queued message was handed to
// the provider, or the provider said the vendor did not take it.
const messageHandoverSchema = z.object({
  ...envelope,
  type: z.literal('message.handover'),
  messageId: identifierSchema,
  state: z.enum(['handed-over', 'missed']),
  refusalCode: z.string().optional(),
  batch: z
    .object({
      commandId: identifierSchema,
      messageIds: z.array(identifierSchema)
    })
    .optional()
})

// Hyper's own note: a Stop ended a turn, so no other message goes out
// until the next send.
const messageHeldSchema = z.object({
  ...envelope,
  type: z.literal('message.held')
})

// Hyper's own note: a held queue was explicitly released, so waiting
// messages may go out again.
const messageReleasedSchema = z.object({
  ...envelope,
  type: z.literal('message.released')
})

// What a provider writes, and the queue's two events.
const eventSchemas = [
  sessionStartedSchema,
  sessionForkedSchema,
  sessionCompactedSchema,
  compactionStartedSchema,
  compactionFinishedSchema,
  sessionRestoredSchema,
  sessionReboundSchema,
  sessionSwitchedSchema,
  sessionHandoffSchema,
  sessionSelectionSchema,
  sessionStateSchema,
  turnStartedSchema,
  turnConfirmedSchema,
  turnCompletedSchema,
  turnDiffSchema,
  planSchema,
  messageUserSchema,
  messageQueuedSchema,
  messageResolvedSchema,
  textDeltaSchema,
  textCompletedSchema,
  reasoningDeltaSchema,
  reasoningCompletedSchema,
  toolStartedSchema,
  toolOutputSchema,
  toolCompletedSchema,
  helperStartedSchema,
  helperCompletedSchema,
  questionSchema,
  questionAnsweredSchema,
  approvalRequestedSchema,
  approvalResolvedSchema,
  errorSchema,
  noticeSchema,
  goalUpdatedSchema,
  goalClearedSchema,
  diagnosticUnmappedSchema,
  usageEventSchema,
  limitsEventSchema,
  workChangedSchema,
  workEndedSchema
] as const

// What a reader accepts, including lines older code wrote.
const [firstEventSchema, ...remainingEventSchemas] = eventSchemas
const entrySchemaFor = (schema: (typeof eventSchemas)[number]) =>
  schema === turnCompletedSchema
    ? turnCompletedEntrySchema
    : schema === errorSchema
      ? errorEntrySchema
      : schema
const entrySchemas = [
  entrySchemaFor(firstEventSchema),
  ...remainingEventSchemas.map(entrySchemaFor)
] as const

export const sessionEventSchema = z.discriminatedUnion('type', [
  ...eventSchemas
])

/**
 * Turn content types, including `question.answered`, which may be turnless
 * when Codex answers an async question after its turn has completed.
 */
export type TurnContentType =
  | Exclude<Extract<WriteEvent, { turnId: string }>['type'], 'turn.confirmed'>
  | 'question.answered'
  | 'approval.requested'
  | 'approval.resolved'

/**
 * One entry per turn content type. The annotation makes a type added to
 * or dropped from the write schema's turn arms a compile error here.
 */
const turnContent: Record<TurnContentType, true> = {
  'text.delta': true,
  'text.completed': true,
  'reasoning.delta': true,
  'reasoning.completed': true,
  'tool.started': true,
  'tool.output': true,
  'tool.completed': true,
  plan: true,
  question: true,
  'question.answered': true,
  'approval.requested': true,
  'approval.resolved': true,
  usage: true,
  'turn.diff': true
}

export const turnContentTypes = listify(turnContent, type => type)

const turnContentSet: ReadonlySet<string> = new Set(turnContentTypes)

/**
 * Turn content is defined by `turnContent` above.
 * Other events, including turnless errors, notices, and session state, do
 * not require a turn. Historic log entries retain the read schema.
 */
export const requiresTurn = <Event extends { type: string }>(
  event: Event
): event is Extract<Event, { type: TurnContentType }> =>
  turnContentSet.has(event.type) &&
  (!['question.answered', 'approval.requested', 'approval.resolved'].includes(
    event.type
  ) ||
    Reflect.get(event, 'turnId') !== undefined)

const inTurn = { turnId: z.string().min(1) }
const inItem = { ...inTurn, itemId: z.string().min(1) }
const planInTurn = { ...inTurn, role: z.enum(planKinds) }

/**
 * The definition of a complete new event, for the content-in-a-turn
 * rule; historic log entries keep the read schema. Each arm narrows its
 * read arm: content requires `turnId`, text and reasoning also `itemId`,
 * and a plan its `role`. The manager's write path does not parse with it
 * today and stays lenient about `turnId` and `itemId`; providers that
 * adopt the rule build their events to it.
 */
export const writeEventSchema = z.discriminatedUnion('type', [
  sessionStartedSchema,
  sessionForkedSchema,
  sessionCompactedSchema,
  compactionStartedSchema,
  compactionFinishedSchema,
  sessionRestoredSchema,
  sessionReboundSchema,
  sessionSwitchedSchema,
  sessionHandoffSchema,
  sessionSelectionSchema,
  sessionStateSchema,
  turnStartedSchema,
  turnConfirmedSchema,
  turnCompletedSchema,
  turnDiffSchema,
  z.discriminatedUnion('state', [
    planSnapshotSchema.safeExtend(planInTurn),
    planClearedSchema.safeExtend(planInTurn)
  ]),
  messageUserSchema,
  messageQueuedSchema,
  messageResolvedSchema,
  textDeltaSchema.safeExtend(inItem),
  textCompletedSchema.safeExtend(inItem),
  reasoningDeltaSchema.safeExtend(inItem),
  reasoningCompletedSchema.safeExtend(inItem),
  z.discriminatedUnion('kind', [
    hostToolStartedSchema.safeExtend(inTurn),
    vendorToolStartedSchema.safeExtend(inTurn)
  ]),
  toolOutputSchema.safeExtend(inTurn),
  z.discriminatedUnion('status', [
    toolFinishedSchema.safeExtend(inTurn),
    toolFailedSchema.safeExtend(inTurn),
    toolStoppedSchema.safeExtend(inTurn)
  ]),
  helperStartedSchema,
  helperCompletedSchema,
  questionSchema.safeExtend(inTurn),
  z.discriminatedUnion('outcome', [
    questionGivenSchema.safeExtend({ turnId: z.string().min(1).optional() }),
    questionDeclinedSchema.safeExtend({
      turnId: z.string().min(1).optional()
    })
  ]),
  approvalRequestedSchema,
  z.discriminatedUnion('outcome', [
    approvalApprovedSchema,
    approvalDeclinedSchema,
    approvalRespondedSchema,
    approvalCancelledSchema,
    approvalUnknownSchema,
    approvalDisconnectedSchema,
    approvalWithdrawnSchema
  ]),
  errorSchema,
  noticeSchema,
  goalUpdatedSchema,
  goalClearedSchema,
  diagnosticUnmappedSchema,
  usageEventSchema,
  limitsEventSchema,
  workChangedSchema,
  workEndedSchema
])

export const sharedEntrySchema = z
  .discriminatedUnion('type', [...entrySchemas, rawEntrySchema])
  .and(z.object({ seq: z.number().int().nonnegative().exactOptional() }))

export const logEntrySchema = z.discriminatedUnion('type', [
  ...entrySchemas,
  rawEntrySchema,
  commandEntrySchema,
  messageHandoverSchema,
  messageHeldSchema,
  messageReleasedSchema
])

export type SessionEvent = z.infer<typeof sessionEventSchema>
/** A session event as a reader holds it, including lines older code wrote. */
export type EventEntry = z.infer<(typeof entrySchemas)[number]>

/**
 * Whether an entry is an event. `command`, `message.handover`,
 * `message.held` and `message.released` entries
 * are Hyper's own: no reader is shown one, and neither they nor vendor
 * frames move a session.
 */
// No return type, so the compiler infers it and checks this list: a new
// entry of Hyper's own left out of it would not compile.
export const isEvent = (entry: LogEntry) =>
  entry.type !== 'command' &&
  entry.type !== 'message.handover' &&
  entry.type !== 'message.held' &&
  entry.type !== 'message.released' &&
  entry.type !== 'raw'
export type RawEntry = z.infer<typeof rawEntrySchema>
/**
 * One entry of a session, as `read()` and `subscribe()` deliver it. `type`
 * says which.
 *
 * @useDeclaredType
 */
export type SharedEntry = z.infer<typeof sharedEntrySchema>
export type LogEntry = z.infer<typeof logEntrySchema>

/** `Omit` applied to each member of a union, so the arms stay apart. */
export type OmitEach<Value, Key extends PropertyKey> = Value extends unknown
  ? Omit<Value, Key>
  : never

/** A complete new event, as `writeEventSchema` defines it. */
export type WriteEvent = z.infer<typeof writeEventSchema>

/**
 * A complete new event before the log stamps it. The manager's write
 * path does not require this shape today; it accepts `SessionEventInput`.
 */
export type WriteEventInput = OmitEach<
  WriteEvent,
  'formatVersion' | 'id' | 'at'
>

/**
 * What a provider emits: an event without the fields the log stamps.
 * The queue's own events are Hyper's to write.
 * Historic provider callers may omit turn and item locations. A plan
 * carries no `role` here; the manager stamps it from the plan id. When a
 * turn was cut off is the manager's to say.
 */
export type SessionEventInput = (
  | Exclude<
      OmitEach<SessionEvent, 'formatVersion' | 'id' | 'at' | 'cutOffAt'>,
      { type: 'plan' | 'message.queued' | 'message.resolved' }
    >
  | OmitEach<
      Extract<
        OmitEach<SessionEvent, 'formatVersion' | 'id' | 'at' | 'cutOffAt'>,
        { type: 'plan' }
      >,
      'role'
    >
) & { cutOffAt?: never }

/**
 * Turn content a provider has mapped but not yet placed in a turn. It
 * becomes a `SessionEventInput` only once the turn is known.
 */
export type UnlocatedContent = OmitEach<
  Extract<SessionEventInput, { type: TurnContentType }>,
  'turnId'
> & { turnId?: undefined }

/** An event a provider has mapped: placed in its turn, or not yet. */
export type MappedEvent = SessionEventInput | UnlocatedContent

/**
 * Where a provider's event sits: in a known turn, or not yet placed.
 * Spread into an event, it keeps the located and unlocated arms apart.
 */
export type TurnPlacement = { turnId: string } | { turnId?: undefined }

/** True when turn content has not yet been placed in a turn. */
export const isUnlocated = (event: MappedEvent): event is UnlocatedContent =>
  requiresTurn(event) && event.turnId === undefined

/**
 * Places turn content when its turn is known; otherwise it stays
 * unlocated. Exported for providers adopting the content-in-a-turn rule;
 * the manager does not require placement.
 */
export const placeContent = (
  event: UnlocatedContent,
  turnId: string | null
): MappedEvent => (turnId === null ? event : { ...event, turnId })

/**
 * Places turn content in the turn the provider resolved for it. With no
 * turn known, Codex refuses to emit it even though the manager still
 * accepts historic provider events without a turn.
 */
export const locateContent = (
  event:
    | UnlocatedContent
    | Extract<SessionEventInput, { type: TurnContentType }>,
  turnId: string | null
): SessionEventInput => {
  if (turnId === null) {
    throw new HyperFailure(
      'invalid-request',
      'Turn content arrived with no turn open.',
      { sessionId: event.sessionId }
    )
  }
  return { ...event, turnId }
}

/**
 * A mapped event ready to write. Turn content still unplaced is refused
 * by this helper, for providers adopting the content-in-a-turn rule; the
 * manager's write path itself would accept it.
 */
export const placedEvent = (event: MappedEvent): SessionEventInput =>
  isUnlocated(event) ? locateContent(event, null) : event
