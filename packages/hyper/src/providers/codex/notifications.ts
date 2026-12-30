import { tryit } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import { jsonValueSchema } from '../../events/json.js'
import {
  type AskedQuestion,
  commandToolSubject,
  type ToolBody,
  type ToolKind
} from '../../events/schema.js'
import { unreachable } from '../../failure.js'
import { mcpResultBody, resultMetaOf } from '../mcp-result.js'
import { codexThreadIdSchema, codexTurnIdSchema } from './protocol.js'
import { shellScript } from './shell-script.js'
import {
  type DynamicContent,
  dynamicBody,
  fileChanges,
  mcpPage,
  mcpResource,
  searchHits
} from './unified.js'
import { threadTokenUsageBodySchema } from './usage.js'

const itemIdSchema = z.string().min(1)

const commandStatusSchema = z.enum([
  'inProgress',
  'completed',
  'failed',
  'declined'
])

const callStatusSchema = z.enum(['inProgress', 'completed', 'failed'])

const userInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), url: z.string().optional() }),
  z.object({ type: z.literal('localImage'), path: z.string().optional() }),
  z.object({ type: z.literal('audio') }),
  z.object({ type: z.literal('localAudio') }),
  z.object({ type: z.literal('skill') }),
  z.object({ type: z.literal('mention') })
])

const messagePhaseSchema = z.enum([
  'commentary',
  'partial_answer',
  'final_answer'
])

const memoryCitationSchema = z.object({
  entries: z.array(
    z.object({
      path: z.string(),
      lineStart: z.number().int(),
      lineEnd: z.number().int(),
      note: z.string()
    })
  )
})

const patchKindSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('add') }),
  z.object({ type: z.literal('delete') }),
  z.object({
    type: z.literal('update'),
    move_path: z.string().nullish()
  })
])

const vendorFileChangeSchema = z.object({
  path: z.string(),
  diff: z.string(),
  kind: patchKindSchema
})

export type VendorFileChange = z.infer<typeof vendorFileChangeSchema>

const codexPlanStepSchema = z.object({
  step: z.string(),
  status: z.enum(['pending', 'inProgress', 'completed'])
})

export type CodexPlanStep = z.infer<typeof codexPlanStepSchema>

// Codex sends the Responses API status as a bare string. A string Hyper
// does not know reads as `unrecognized`; a non-string still fails the item.
const imageGenerationStatusSchema = z
  .string()
  .pipe(
    z
      .enum([
        'in_progress',
        'generating',
        'completed',
        'failed',
        'cancelled',
        'unrecognized'
      ])
      .catch('unrecognized')
  )

const dynamicContentSchema = z
  .object({
    type: z.string(),
    text: z.string().optional(),
    imageUrl: z.string().optional()
  })
  .transform((item): DynamicContent => {
    if (item.type === 'inputText' && item.text !== undefined) {
      return { type: 'inputText', text: item.text }
    }
    if (item.type === 'inputImage' && item.imageUrl !== undefined) {
      return { type: 'inputImage', imageUrl: item.imageUrl }
    }
    return { type: 'other' }
  })

const mcpAppUiSchema = z
  .object({
    resourceUri: z.string(),
    preferredModelDisplayMode: z
      .enum(['inline', 'fullscreen'])
      .optional()
      .catch(undefined)
  })
  .nullish()
  .catch(undefined)

const asyncQuestionSchema = z.object({
  title: z.string(),
  options: z.array(z.string()).nullish()
})

// An unknown kind is not a helper event. The item still parses, so a
// new kind does not make the notification unreadable.
const subAgentKindSchema = z.union([
  z.enum(['started', 'interacted', 'interrupted', 'completed']),
  z.string().transform(() => null)
])

/**
 * The fields a `subAgentActivity` uses to claim its child thread.
 * `kind` says whether this frame puts the child to work (`started`,
 * `interacted`); an unknown kind reads as null.
 * `model` is the model Codex named for that child, when it sent one.
 * Schema: `schema.gen.ts` item at the `subAgentActivity` arm (`kind` is
 * `started | interacted | interrupted | completed`). A captured frame
 * also sends `model` (string or null); an older schema omits it.
 */
export const subAgentChildSchema = z.object({
  type: z.literal('subAgentActivity'),
  agentThreadId: codexThreadIdSchema,
  kind: subAgentKindSchema,
  model: z.string().nullish()
})

const subAgentActivitySchema = subAgentChildSchema.extend({
  id: itemIdSchema,
  agentPath: z.string().nullish()
})

const knownItemSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('userMessage'),
    id: itemIdSchema,
    clientId: z.string().min(1).nullish(),
    content: z.array(userInputSchema)
  }),
  z.object({
    type: z.literal('agentMessage'),
    id: itemIdSchema,
    text: z.string(),
    phase: messagePhaseSchema.nullish().catch(undefined),
    delivery: z.literal('async').nullish(),
    memoryCitation: memoryCitationSchema.nullish().catch(undefined),
    questions: z.array(asyncQuestionSchema).nullish()
  }),
  z.object({
    type: z.literal('plan'),
    id: itemIdSchema,
    text: z.string()
  }),
  z.object({
    type: z.literal('reasoning'),
    id: itemIdSchema,
    summary: z.array(z.string()).default([]),
    content: z.array(z.string()).default([])
  }),
  z.object({
    type: z.literal('commandExecution'),
    id: itemIdSchema,
    command: z.string(),
    status: commandStatusSchema,
    exitCode: z.number().int().nullish(),
    processId: z.string().nullish(),
    aggregatedOutput: z.string().nullish()
  }),
  z.object({
    type: z.literal('fileChange'),
    id: itemIdSchema,
    status: commandStatusSchema,
    changes: z.array(vendorFileChangeSchema)
  }),
  z.object({
    type: z.literal('webSearch'),
    id: itemIdSchema,
    query: z.string(),
    results: z.array(jsonValueSchema).nullish()
  }),
  z.object({
    type: z.literal('mcpToolCall'),
    id: itemIdSchema,
    server: z.string(),
    tool: z.string(),
    status: callStatusSchema,
    arguments: jsonValueSchema,
    result: jsonValueSchema.nullish(),
    error: z.object({ message: z.string() }).nullish(),
    mcpAppUi: mcpAppUiSchema,
    mcpAppResourceUri: z.string().nullish(),
    appContext: z
      .object({ resourceUri: z.string().nullish() })
      .nullish()
      .catch(undefined)
  }),
  z.object({
    type: z.literal('dynamicToolCall'),
    id: itemIdSchema,
    tool: z.string(),
    namespace: z.string().nullish(),
    status: callStatusSchema,
    success: z.boolean().nullish(),
    arguments: jsonValueSchema,
    contentItems: z.array(dynamicContentSchema).nullish()
  }),
  z
    .object({
      type: z.literal('sleep'),
      id: itemIdSchema,
      durationMs: z.number().nonnegative()
    })
    .catchall(jsonValueSchema),
  z
    .object({
      type: z.literal('hookPrompt'),
      id: itemIdSchema,
      fragments: z.array(jsonValueSchema)
    })
    .catchall(jsonValueSchema),
  z
    .object({
      type: z.literal('functionCallOutput'),
      id: itemIdSchema,
      name: z.string(),
      output: jsonValueSchema
    })
    .catchall(jsonValueSchema),
  z
    .object({
      type: z.literal('enteredReviewMode'),
      id: itemIdSchema,
      review: z.string()
    })
    .catchall(jsonValueSchema),
  z
    .object({
      type: z.literal('exitedReviewMode'),
      id: itemIdSchema,
      review: z.string()
    })
    .catchall(jsonValueSchema),
  z.object({
    type: z.literal('imageView'),
    id: itemIdSchema,
    path: z.string()
  }),
  z.object({
    type: z.literal('imageGeneration'),
    id: itemIdSchema,
    status: imageGenerationStatusSchema,
    // The image's base64 bytes. 0.177.4 sends it; its schema omits it.
    result: z.string().nullish(),
    savedPath: z.string().nullish(),
    revisedPrompt: z.string().nullish(),
    failure: z
      .object({
        type: z.literal('usageLimitExceeded'),
        limitId: z.string(),
        resetsAt: z.number().nullish()
      })
      .nullish()
      .catch(undefined)
  }),
  z.object({
    type: z.literal('collabAgentToolCall'),
    id: itemIdSchema,
    tool: z.enum([
      'spawnAgent',
      'sendInput',
      'resumeAgent',
      'wait',
      'closeAgent',
      'sendMessage',
      'followupTask',
      'interruptAgent',
      'listAgents'
    ]),
    status: z.enum(['inProgress', 'completed', 'failed', 'interrupted']),
    receiverThreadIds: z.array(codexThreadIdSchema),
    prompt: z.string().nullish()
  }),
  subAgentActivitySchema
])

const knownItemTypes: ReadonlySet<string> = new Set(
  knownItemSchema.options.map(option => option.shape.type.value)
)

// Every item type Hyper does not read: ignored, or reported unmapped. A
// known type that does not match its schema is not one of these; it is
// reported as unreadable.
const otherItemSchema = z
  .object({
    type: z
      .string()
      .min(1)
      .refine(type => !knownItemTypes.has(type)),
    id: itemIdSchema.optional().catch(undefined)
  })
  .transform(item => ({
    type: 'other' as const,
    vendorType: item.type,
    id: item.id ?? null
  }))

export const threadItemSchema = z.union([knownItemSchema, otherItemSchema])

export type ThreadItem = z.output<typeof threadItemSchema>

export type AgentMessageItem = Extract<ThreadItem, { type: 'agentMessage' }>

export type UserMessageItem = Extract<ThreadItem, { type: 'userMessage' }>

export type PlanItem = Extract<ThreadItem, { type: 'plan' }>

export type ImageViewItem = Extract<ThreadItem, { type: 'imageView' }>

export type ImageGenerationItem = Extract<
  ThreadItem,
  { type: 'imageGeneration' }
>

export type ToolItem = Extract<
  ThreadItem,
  {
    type:
      | 'commandExecution'
      | 'fileChange'
      | 'webSearch'
      | 'mcpToolCall'
      | 'dynamicToolCall'
      | 'sleep'
      | 'hookPrompt'
      | 'functionCallOutput'
      | 'enteredReviewMode'
      | 'exitedReviewMode'
  }
>

export type CollabItem = Extract<ThreadItem, { type: 'collabAgentToolCall' }>

export type SubAgentItem = Extract<ThreadItem, { type: 'subAgentActivity' }>

export type ToolItemStatus = z.infer<typeof commandStatusSchema>

const deltaParams = z.object({
  threadId: codexThreadIdSchema,
  turnId: codexTurnIdSchema,
  itemId: itemIdSchema,
  delta: z.string()
})

const itemParams = z.object({
  threadId: codexThreadIdSchema,
  turnId: codexTurnIdSchema,
  item: threadItemSchema
})

const authRecoveryParams = z.object({
  message: z.string(),
  provider: z.string(),
  threadId: codexThreadIdSchema,
  turnId: codexTurnIdSchema
})

// The `codexErrorInfo` variants Hyper classifies by name. The decoded
// variant stays an open string; these are the ones compared against.

// Codex's generated tagged enum is open to future string and object variants.
// Decode every JSON shape so an unknown variant cannot reject the whole frame.
const codexErrorInfoSchema = jsonValueSchema.transform(info => {
  if (typeof info === 'string')
    return { variant: info, stringVariant: true, httpStatusCode: null }
  if (typeof info !== 'object' || info === null || Array.isArray(info))
    return { variant: null, stringVariant: false, httpStatusCode: null }
  const [variant, value] = Object.entries(info)[0] ?? [null, null]
  const httpStatusCode =
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value['httpStatusCode'] === 'number' &&
    Number.isInteger(value['httpStatusCode']) &&
    value['httpStatusCode'] >= 100 &&
    value['httpStatusCode'] <= 599
      ? value['httpStatusCode']
      : null
  return { variant, stringVariant: false, httpStatusCode }
})

const codexTurnErrorFields = z.object({
  message: z.string(),
  resetsAt: z.number().nullish(),
  codexErrorInfo: codexErrorInfoSchema.nullish(),
  additionalDetails: z.string().nullish()
})

const codexTurnErrorSchema = jsonValueSchema.transform((raw, context) => {
  const parsed = codexTurnErrorFields.safeParse(raw)
  if (!parsed.success) {
    context.issues.push({
      code: 'custom',
      input: raw,
      message: parsed.error.message
    })
    return z.NEVER
  }
  return { ...parsed.data, raw }
})

export type CodexTurnError = z.infer<typeof codexTurnErrorSchema>

/** Every notification Hyper reads, keyed by method. */
export const codexNotificationSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('turn/started'),
    params: z.object({
      threadId: codexThreadIdSchema,
      turn: z.object({ id: codexTurnIdSchema })
    })
  }),
  z.object({
    method: z.literal('turn/completed'),
    params: z.object({
      threadId: codexThreadIdSchema,
      turn: z.object({
        id: codexTurnIdSchema,
        status: z.enum(['completed', 'interrupted', 'failed', 'inProgress']),
        error: codexTurnErrorSchema.nullish(),
        // The turn's last agent message, or nothing. Any other shape reads as
        // nothing, so that no text is dropped for it.
        items: z
          .array(
            z.object({ type: z.literal('agentMessage'), id: itemIdSchema })
          )
          .max(1)
          .catch([])
      })
    })
  }),
  z.object({
    method: z.literal('error'),
    params: z.object({
      threadId: codexThreadIdSchema,
      turnId: codexTurnIdSchema,
      willRetry: z.boolean(),
      error: codexTurnErrorSchema
    })
  }),
  z.object({
    method: z.literal('modelProvider/authRecoveryStarted'),
    params: authRecoveryParams
  }),
  z.object({
    method: z.literal('modelProvider/authRecoveryCompleted'),
    params: authRecoveryParams
  }),
  z.object({
    method: z.literal('item/agentMessage/delta'),
    params: deltaParams
  }),
  z.object({
    method: z.literal('item/plan/delta'),
    params: deltaParams
  }),
  z.object({
    method: z.literal('turn/plan/updated'),
    params: z.object({
      threadId: codexThreadIdSchema,
      turnId: codexTurnIdSchema,
      plan: z.array(codexPlanStepSchema),
      explanation: z.string().nullish()
    })
  }),
  z.object({
    method: z.literal('item/reasoning/summaryTextDelta'),
    params: deltaParams.extend({ summaryIndex: z.number().int() })
  }),
  z.object({
    method: z.literal('item/reasoning/textDelta'),
    params: deltaParams.extend({ contentIndex: z.number().int() })
  }),
  z.object({
    method: z.literal('item/commandExecution/outputDelta'),
    params: deltaParams
  }),
  z.object({
    method: z.literal('item/started'),
    params: itemParams
  }),
  z.object({
    method: z.literal('item/completed'),
    params: itemParams
  }),
  z.object({
    method: z.literal('thread/status/changed'),
    params: z.object({
      threadId: codexThreadIdSchema,
      status: z.object({
        type: z.enum(['notLoaded', 'idle', 'systemError', 'active'])
      })
    })
  }),
  z.object({
    method: z.literal('thread/tokenUsage/updated'),
    params: z.object({
      threadId: codexThreadIdSchema,
      turnId: codexTurnIdSchema,
      tokenUsage: threadTokenUsageBodySchema
    })
  }),
  z.object({
    method: z.literal('mcpServer/startupStatus/updated'),
    params: z.object({
      name: z.string().min(1),
      status: z.enum(['starting', 'ready', 'failed', 'cancelled']),
      error: z.string().nullish(),
      failureReason: z.enum(['reauthenticationRequired']).nullish(),
      threadId: codexThreadIdSchema.nullish()
    })
  })
])

export type CodexNotification = z.infer<typeof codexNotificationSchema>

export type McpStartupNotification = Extract<
  CodexNotification,
  { method: 'mcpServer/startupStatus/updated' }
>

const readMethods: ReadonlySet<string> = new Set(
  codexNotificationSchema.options.map(option => option.shape.method.value)
)

/** Whether Hyper reads this method. A read method must match its schema. */
export const readsNotification = (
  method: string
): method is CodexNotification['method'] => readMethods.has(method)

export type AsyncAgentQuestion = {
  questions: [AskedQuestion, ...AskedQuestion[]]
}

// Codex 0.174 completes an agentMessage with delivery "async" and a
// questions array. The answer is the next ordinary message, so every
// question takes a typed answer; ids are positions. T3 treats the native id
// as `async:<itemId>` (`CodexAdapterV2.ts` around 6535).
export const readAsyncAgentQuestion = (
  item: AgentMessageItem
): AsyncAgentQuestion | null => {
  if (item.delivery !== 'async') return null
  const [first, ...rest] = (item.questions ?? []).map(
    (question, index): AskedQuestion => ({
      id: String(index + 1),
      text: question.title,
      options: (question.options ?? []).map(label => ({ label })),
      multiSelect: false,
      allowsText: true
    })
  )
  return first === undefined ? null : { questions: [first, ...rest] }
}

/** A string, or null when it is absent or empty. */
export const nonEmpty = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value.length === 0 ? null : value

export const userText = (item: UserMessageItem): string => {
  const parts: string[] = []
  for (const part of item.content) {
    if (part.type === 'text') parts.push(part.text)
  }
  return parts.join('')
}

export const jsonText = (value: JsonValue): string => {
  const [error, text] = tryit(() => JSON.stringify(value))()
  if (error !== undefined || text === undefined) return ''
  return text
}

/** A tool call as Codex describes it in an item frame. */
export type ToolStart = {
  name: string
  kind: ToolKind
  input: string
  subject?: string
  output: string[]
  processId: string | null
}

export type DescribedTool = {
  tool: ToolStart
  exitCode: number | null
  status: ToolItemStatus
  nativeActivity?: true
} & ToolBody

export const isToolItem = (item: ThreadItem): item is ToolItem => {
  switch (item.type) {
    case 'commandExecution':
    case 'fileChange':
    case 'webSearch':
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'sleep':
    case 'hookPrompt':
    case 'functionCallOutput':
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return true
    case 'userMessage':
    case 'agentMessage':
    case 'plan':
    case 'imageView':
    case 'imageGeneration':
    case 'reasoning':
    case 'collabAgentToolCall':
    case 'subAgentActivity':
    case 'other':
      return false
    default:
      return unreachable(item)
  }
}

/** Paths a file approval can safely name, including move destinations. */
export const fileChangeApprovalPaths = (
  item: Extract<ThreadItem, { type: 'fileChange' }>
): string[] | null => {
  if (
    item.changes.some(
      change =>
        change.path.length === 0 ||
        (change.kind.type === 'update' && change.kind.move_path === '')
    )
  )
    return null
  return [
    ...new Set(
      item.changes.flatMap(change => [
        change.path,
        ...(change.kind.type === 'update' && change.kind.move_path
          ? [change.kind.move_path]
          : [])
      ])
    )
  ]
}

export const toolOf = (item: ToolItem): DescribedTool => {
  switch (item.type) {
    case 'commandExecution': {
      const subject = commandToolSubject(
        shellScript(item.command) ?? item.command
      )
      return {
        tool: {
          name: 'command',
          kind: 'command',
          input: item.command,
          ...(subject === null ? {} : { subject }),
          output: [],
          processId: nonEmpty(item.processId)
        },
        exitCode: item.exitCode ?? null,
        status: item.status
      }
    }
    case 'fileChange': {
      const paths = item.changes.map(change => change.path)
      const lines = item.changes
        .map(change => `${change.kind.type} ${change.path}`)
        .join('\n')
      const changes = fileChanges(item.changes)
      return {
        tool: {
          name: 'file-change',
          kind: 'file-change',
          input: paths.length === 0 ? 'file' : paths.join(', '),
          ...(nonEmpty(paths[0]) === null ? {} : { subject: paths[0] }),
          output: lines.length === 0 ? [] : [lines],
          processId: null
        },
        exitCode: null,
        status: item.status,
        ...(changes === undefined ? {} : { changes })
      }
    }
    case 'webSearch': {
      const hits = searchHits(item.results)
      return {
        tool: {
          name: 'web-search',
          kind: 'web-search',
          input: item.query,
          ...(nonEmpty(item.query) === null ? {} : { subject: item.query }),
          output: [],
          processId: null
        },
        exitCode: null,
        status: 'completed',
        ...(hits === undefined ? {} : { hits })
      }
    }
    case 'mcpToolCall': {
      const detail = nonEmpty(item.error?.message)
      const result = mcpResultBody(item.result ?? undefined)
      const body =
        detail ??
        (result === null
          ? item.result === undefined || item.result === null
            ? ''
            : jsonText(item.result)
          : result.output)
      const resource = mcpResource(item)
      const page = mcpPage(item)
      const resultMeta = resultMetaOf(item.result ?? undefined)
      return {
        tool: {
          name: `${item.server}/${item.tool}`,
          kind: 'mcp',
          input: jsonText(item.arguments),
          output: body.length === 0 ? [] : [body],
          processId: null
        },
        exitCode: null,
        status: item.status,
        ...(resource === undefined ? {} : { resources: [resource] }),
        ...(result?.images === undefined ? {} : { images: result.images }),
        ...(result?.structured === undefined
          ? {}
          : { structured: result.structured }),
        ...(resultMeta === undefined ? {} : { resultMeta }),
        ...(page === undefined ? {} : { page })
      }
    }
    case 'dynamicToolCall': {
      const content = dynamicBody(item.contentItems)
      return {
        tool: {
          name: item.tool,
          kind: 'other',
          input: jsonText(item.arguments),
          output: content.output.length === 0 ? [] : [content.output],
          processId: null
        },
        exitCode: null,
        status: item.success === false ? 'failed' : item.status,
        ...(content.images === undefined ? {} : { images: content.images })
      }
    }
    case 'sleep':
      return {
        tool: {
          name: item.type,
          kind: 'other',
          input: '',
          output: [],
          processId: null
        },
        nativeActivity: true,
        durationMs: item.durationMs,
        structured: item,
        exitCode: null,
        status: 'completed'
      }
    case 'hookPrompt':
    case 'functionCallOutput':
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return {
        tool: {
          name: item.type,
          kind: 'other',
          input: '',
          output: [
            item.type === 'hookPrompt'
              ? jsonText(item.fragments)
              : item.type === 'functionCallOutput'
                ? typeof item.output === 'string'
                  ? item.output
                  : jsonText(item.output)
                : item.review
          ],
          processId: null
        },
        nativeActivity: true,
        structured: item,
        exitCode: null,
        status: 'completed'
      }
    default:
      return unreachable(item)
  }
}

const warningNoticeSchema = z.object({ message: z.string() })

const configWarningNoticeSchema = z.object({
  summary: z.string(),
  details: z.string().nullish(),
  path: z.string().nullish()
})

const deprecationNoticeSchema = z.object({
  summary: z.string(),
  details: z.string().nullish()
})

const rerouteNoticeSchema = z.object({
  fromModel: z.string().min(1),
  toModel: z.string().min(1)
})

const reroutedModelSchema = rerouteNoticeSchema.extend({
  turnId: codexTurnIdSchema
})

/** The model a `model/rerouted` frame switched this turn to, when the frame names one. */
export const readReroutedModel = (
  params: JsonValue | undefined
): Pick<z.infer<typeof reroutedModelSchema>, 'toModel' | 'turnId'> | null => {
  const read = reroutedModelSchema.safeParse(params)
  if (!read.success) return null
  return { toModel: read.data.toModel, turnId: read.data.turnId }
}

const bufferingNoticeSchema = z.object({
  model: z.string().min(1),
  showBufferingUi: z.boolean(),
  reasons: z.array(z.string()).optional()
})

const joinedVendorText = (
  parts: readonly (string | null | undefined)[]
): string | null => {
  const text = parts
    .flatMap(part =>
      part === undefined || part === null || part.trim().length === 0
        ? []
        : [part.trim()]
    )
    .join('\n')
  return text.length === 0 ? null : text
}

/**
 * What a notice frame comes to: vendor text to show, or handled with
 * nothing to show (`silent`). Null leaves the frame on its existing path.
 */
export type CodexNotice = { kind: 'text'; text: string } | { kind: 'silent' }

type NoticeReader = (params: JsonValue | undefined) => CodexNotice | null

const shown = (text: string | null): CodexNotice | null =>
  text === null ? null : { kind: 'text', text }

// Pairs a notice's schema with its formatter so each formatter only ever sees
// the shape its own schema parsed. A failed parse leaves the frame alone.
const noticeReader =
  <Data>(
    schema: z.ZodType<Data>,
    format: (data: Data) => CodexNotice | null
  ): NoticeReader =>
  params => {
    const read = schema.safeParse(params)
    return read.success ? format(read.data) : null
  }

const warningNotice = noticeReader(warningNoticeSchema, data =>
  shown(joinedVendorText([data.message]))
)

const codexNotices = {
  warning: warningNotice,
  guardianWarning: warningNotice,
  configWarning: noticeReader(configWarningNoticeSchema, data =>
    shown(joinedVendorText([data.summary, data.details, data.path]))
  ),
  deprecationNotice: noticeReader(deprecationNoticeSchema, () => ({
    kind: 'silent'
  })),
  'model/rerouted': noticeReader(rerouteNoticeSchema, data =>
    shown(`Rerouted from ${data.fromModel} to ${data.toModel}.`)
  ),
  // Buffering that asks for no UI is understood and shows nothing.
  'model/safetyBuffering/updated': noticeReader(bufferingNoticeSchema, data =>
    data.showBufferingUi
      ? shown(
          joinedVendorText(data.reasons ?? []) ??
            `Safety buffering for ${data.model}.`
        )
      : { kind: 'silent' }
  )
} satisfies Record<string, NoticeReader>

/** Codex notification methods Hyper shows as a notice. */
export type CodexNoticeMethod = keyof typeof codexNotices

const noticeReaders: ReadonlyMap<string, NoticeReader> = new Map(
  Object.entries(codexNotices)
)

/** Whether Hyper reads `method` as a notice, readable or not. */
export const isCodexNoticeMethod = (method: string): boolean =>
  noticeReaders.has(method)

/**
 * What Hyper does with a notice notification: show its vendor wording, or
 * nothing. Null leaves the frame on its existing path: ignored, or reported
 * unmapped.
 */
export const codexNotice = (
  method: string,
  params: JsonValue | undefined
): CodexNotice | null => noticeReaders.get(method)?.(params) ?? null
