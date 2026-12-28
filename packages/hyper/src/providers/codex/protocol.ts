import { z } from 'zod'
import { type JsonValue, jsonValueSchema } from '../../events/json.js'
import { accountReadSchema } from './account.js'

/**
 * The Codex app-server JSON-RPC protocol, as Hyper uses it. The shapes
 * follow `codex app-server generate-json-schema` for Codex 0.174 and name
 * only the fields Hyper reads.
 */

export const codexThreadIdSchema = z
  .string()
  .min(1)
  .brand<'CodexThreadId'>()
  .describe('A Codex thread id. Hyper stores it as the vendor session id.')

export type CodexThreadId = z.infer<typeof codexThreadIdSchema>

export const codexTurnIdSchema = z
  .string()
  .min(1)
  .brand<'CodexTurnId'>()
  .describe('A Codex turn id, unique within its thread.')

export type CodexTurnId = z.infer<typeof codexTurnIdSchema>

/** The id of a JSON-RPC request, from either side. */
export const requestIdSchema = z.union([z.string().min(1), z.number()])

export type CodexRequestId = z.infer<typeof requestIdSchema>

// Labels route a frame to its session and tag the raw log. Each one is read
// on its own, so one odd label does not hide the others. A label never
// becomes event content: the method's own schema decides whether the frame
// is read.
const label = <Schema extends z.ZodType>(schema: Schema) =>
  schema.optional().catch(undefined)

const frameLabelsSchema = z
  .object({
    threadId: label(codexThreadIdSchema),
    conversationId: label(codexThreadIdSchema),
    turnId: label(codexTurnIdSchema),
    itemId: label(z.string().min(1)),
    item: label(z.object({ id: label(z.string().min(1)) }))
  })
  .catch({})

export type FrameLabels = z.infer<typeof frameLabelsSchema>

const labelsOf = (params: JsonValue | undefined): FrameLabels =>
  frameLabelsSchema.parse(params ?? {})

const serverRequestFrameSchema = z
  .object({
    id: requestIdSchema,
    method: z.string(),
    params: jsonValueSchema.optional()
  })
  .transform(frame => ({
    kind: 'request' as const,
    id: frame.id,
    method: frame.method,
    params: frame.params,
    labels: labelsOf(frame.params)
  }))

const errorFrameSchema = z
  .object({
    id: requestIdSchema,
    error: z.object({
      code: z.number(),
      message: z.string()
    })
  })
  .transform(frame => ({
    kind: 'error' as const,
    id: frame.id,
    code: frame.error.code,
    message: frame.error.message
  }))

const responseFrameSchema = z
  .object({
    id: requestIdSchema,
    result: jsonValueSchema
  })
  .transform(frame => ({
    kind: 'response' as const,
    id: frame.id,
    result: frame.result
  }))

const notificationFrameSchema = z
  .object({
    method: z.string(),
    params: jsonValueSchema.optional()
  })
  .transform(frame => ({
    kind: 'notification' as const,
    method: frame.method,
    params: frame.params,
    labels: labelsOf(frame.params)
  }))

/**
 * One frame from Codex. A request carries an id and a method, a response
 * an id and a result or an error, and a notification only a method. The
 * order matters: a request also has the fields a notification has.
 */
export const codexFrameSchema = z.union([
  serverRequestFrameSchema,
  errorFrameSchema,
  responseFrameSchema,
  notificationFrameSchema
])

export type CodexFrame = z.output<typeof codexFrameSchema>

export type ServerRequestFrame = Extract<CodexFrame, { kind: 'request' }>

const threadResultSchema = z.object({
  thread: z.object({ id: codexThreadIdSchema })
})

// A fork's thread says whether Codex kept it off disk.
const forkResultSchema = z.object({
  thread: z.object({ id: codexThreadIdSchema, ephemeral: z.boolean() })
})

const listedPageSchema = z.object({
  data: z.array(jsonValueSchema),
  nextCursor: z.string().nullish()
})

const loginStartSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('chatgpt'),
    authUrl: z.string(),
    loginId: z.string()
  }),
  z.object({
    type: z.literal('chatgptDeviceCode'),
    loginId: z.string(),
    verificationUrl: z.string(),
    userCode: z.string()
  }),
  z.object({
    type: z.enum(['apiKey', 'chatgptAuthTokens', 'amazonBedrock'])
  })
])

// Codex 0.174 `ThreadListResponse`: `createdAt` is Unix seconds, and
// `originator` is the client name Hyper starts Codex with.
const threadPageSchema = z.object({
  data: z.array(
    z.object({
      id: codexThreadIdSchema,
      createdAt: z.number(),
      originator: z.string().nullish()
    })
  ),
  nextCursor: z.string().min(1).nullish()
})

const terminalPageSchema = z.object({
  data: z.array(z.object({ processId: z.string().min(1) })),
  nextCursor: z.string().min(1).nullish()
})

// A result Hyper does not read. Any object is accepted.
const unreadResultSchema = z.object({})

const codexResults = {
  initialize: {
    schema: unreadResultSchema,
    unreadable: 'Codex sent a response that could not be read.'
  },
  'account/read': {
    schema: accountReadSchema,
    unreadable: 'Codex did not report a signed-in account.'
  },
  'account/login/start': {
    schema: loginStartSchema,
    unreadable: 'Codex returned an unexpected sign-in response.'
  },
  'account/login/cancel': {
    schema: unreadResultSchema,
    unreadable: 'Codex sent a response that could not be read.'
  },
  // A read of the account's rate limits. It does not start a thread or a turn.
  'account/rateLimits/read': {
    schema: z.unknown(),
    unreadable: 'Codex did not report its limits.'
  },
  'model/list': {
    schema: listedPageSchema,
    unreadable: 'Codex did not report its models.'
  },
  // A folder's skills. It needs no thread and starts none.
  'skills/list': {
    schema: jsonValueSchema,
    unreadable: 'Codex did not report its skills.'
  },
  'thread/start': {
    schema: threadResultSchema,
    unreadable: 'Codex did not start a thread.'
  },
  'thread/resume': {
    schema: threadResultSchema,
    unreadable: 'Codex did not start a thread.'
  },
  // A new thread copied from one on disk; the original is left as it was.
  'thread/fork': {
    schema: forkResultSchema,
    unreadable: 'Codex did not fork the thread.'
  },
  'thread/unarchive': {
    schema: threadResultSchema,
    unreadable: 'Codex did not start a thread.'
  },
  'thread/read': {
    schema: z.object({
      thread: z.object({ id: codexThreadIdSchema, path: z.string().nullable() })
    }),
    unreadable: 'Codex did not report the scratch thread.'
  },
  'thread/delete': {
    schema: unreadResultSchema,
    unreadable: 'Codex did not confirm deletion of the scratch thread.'
  },
  'thread/list': {
    schema: threadPageSchema,
    unreadable: 'Codex did not list its threads.'
  },
  'turn/start': {
    schema: z.object({ turn: z.object({ id: codexTurnIdSchema }) }),
    unreadable: 'Codex did not start a turn.'
  },
  'turn/steer': {
    schema: unreadResultSchema,
    unreadable: 'Codex sent a response that could not be read.'
  },
  'turn/interrupt': {
    schema: unreadResultSchema,
    unreadable: 'Codex sent a response that could not be read.'
  },
  'thread/backgroundTerminals/list': {
    schema: terminalPageSchema,
    unreadable: 'Codex did not list its commands.'
  },
  'thread/backgroundTerminals/terminate': {
    schema: z.object({ terminated: z.boolean() }),
    unreadable: 'Codex did not report whether it stopped a command.'
  }
} as const

export type CodexMethod = keyof typeof codexResults

export type CodexResult = {
  [Method in CodexMethod]: z.output<(typeof codexResults)[Method]['schema']>
}

/** Each method's result schema, typed by the method that answers to it. */
export const codexResultSchemas: {
  [Method in CodexMethod]: z.ZodType<CodexResult[Method]>
} = {
  initialize: codexResults.initialize.schema,
  'account/read': codexResults['account/read'].schema,
  'account/login/start': codexResults['account/login/start'].schema,
  'account/login/cancel': codexResults['account/login/cancel'].schema,
  'account/rateLimits/read': codexResults['account/rateLimits/read'].schema,
  'model/list': codexResults['model/list'].schema,
  'skills/list': codexResults['skills/list'].schema,
  'thread/start': codexResults['thread/start'].schema,
  'thread/resume': codexResults['thread/resume'].schema,
  'thread/fork': codexResults['thread/fork'].schema,
  'thread/unarchive': codexResults['thread/unarchive'].schema,
  'thread/read': codexResults['thread/read'].schema,
  'thread/delete': codexResults['thread/delete'].schema,
  'thread/list': codexResults['thread/list'].schema,
  'turn/start': codexResults['turn/start'].schema,
  'turn/steer': codexResults['turn/steer'].schema,
  'turn/interrupt': codexResults['turn/interrupt'].schema,
  'thread/backgroundTerminals/list':
    codexResults['thread/backgroundTerminals/list'].schema,
  'thread/backgroundTerminals/terminate':
    codexResults['thread/backgroundTerminals/terminate'].schema
}

/** What a caller is told when a method's result does not match its schema. */
export const unreadableResult = (method: CodexMethod): string =>
  codexResults[method].unreadable

export type ModelListResult = CodexResult['model/list']

type TextInput = { type: 'text'; text: string }

export type McpServerConfig = {
  command: string
  args: string[]
  env?: Record<string, string>
}

export type ThreadConfig = Record<string, string | boolean | McpServerConfig>

export type DynamicTool = {
  type: 'function'
  name: string
  description: string
  inputSchema: { [key: string]: JsonValue }
}

/** What `thread/start` and `thread/resume` both take. */
export type ThreadParams = {
  cwd: string
  model: string
  approvalPolicy: string | boolean
  sandbox?: 'danger-full-access' | 'read-only' | 'workspace-write'
  config: ThreadConfig
  developerInstructions?: string
  /**
   * A service tier id, or null. Codex 0.174 reads this field as a double
   * option (`string | null | null` in `generate-ts`): an omitted key
   * keeps the thread's tier, or the user's own config on a new thread,
   * and JSON null resets it to Codex's "default" sentinel, overriding
   * that config. Hyper sends null only to clear a tier it sent before.
   */
  serviceTier?: string | boolean | null
}

/** Codex keeps a thread's tools for life, so only a start can name them. */
export type ThreadStartParams = ThreadParams & { dynamicTools?: DynamicTool[] }

/** The params Hyper sends with each method. */
export type CodexParams = {
  initialize: {
    clientInfo: { name: string; title: string; version: string }
    capabilities: {
      experimentalApi: boolean
      optOutNotificationMethods: string[]
    }
  }
  'account/read': { refreshToken: boolean }
  'account/login/start': { type: 'chatgpt' | 'chatgptDeviceCode' }
  'account/login/cancel': { loginId: string }
  /** No fields. The read spends no turn. */
  'account/rateLimits/read': Record<string, never>
  /** `includeHidden` keeps models Codex hides from its own picker. No turn. */
  'model/list': { cursor?: string; includeHidden?: boolean }
  /** The folders to list skills for. No thread, no turn. */
  'skills/list': { cwds: string[] }
  'thread/read': { threadId: CodexThreadId; includeTurns: false }
  'thread/delete': { threadId: CodexThreadId }
  'thread/start': ThreadStartParams
  'thread/resume': ThreadParams & {
    threadId: CodexThreadId
    excludeTurns: true
  }
  /**
   * `lastTurnId` forks through that turn, inclusive; it cannot be running.
   * An `ephemeral` fork is kept only by the running app-server, never on
   * disk. `excludeTurns` leaves the copied history out of the answer; Codex
   * refuses an ephemeral fork without it.
   */
  'thread/fork': ThreadParams & {
    threadId: CodexThreadId
    lastTurnId?: CodexTurnId
    ephemeral: boolean
    excludeTurns: true
  }
  'thread/unarchive': { threadId: CodexThreadId }
  'thread/list': {
    cwd: string
    sourceKinds: ['appServer']
    sortKey: 'created_at'
    sortDirection: 'desc'
    limit: number
    cursor?: string
  }
  'turn/start': {
    threadId: CodexThreadId
    input: TextInput[]
    model: string
    /**
     * Left off when the model takes no effort. Never null: Codex 0.174
     * reads `effort` as a single option, so null means the same as an
     * omitted key and the thread keeps the effort it last ran with.
     */
    effort?: string | boolean
    /**
     * A service tier id, or null. Codex keeps a tier sent here for this
     * turn and every later one, and an omitted key inherits it. As on
     * `ThreadParams`, null resets the thread to the "default" sentinel;
     * Hyper sends it only to clear a tier it sent before.
     */
    serviceTier?: string | boolean | null
    /**
     * `TurnStartParams.summary` in the Codex 0.174 schema: a
     * `ReasoningSummary` (`"auto" | "concise" | "detailed" | "none"`) or
     * null. It goes over the config's `model_reasoning_summary`, and
     * without either Codex uses its model's default, which is none on
     * current models. Hyper sends the consumer's `model_reasoning_summary`
     * when given, else the person's own from `config/read`, else `"auto"`.
     * The consumer's value goes to Codex as given, a non-string too; Codex
     * decides whether to take it. Thread start and thread resume have no
     * summary field.
     */
    summary: JsonValue
    sandboxPolicy?: { type: 'dangerFullAccess' | 'readOnly' | 'workspaceWrite' }
  }
  'turn/steer': {
    threadId: CodexThreadId
    expectedTurnId: CodexTurnId
    clientUserMessageId: string
    input: TextInput[]
  }
  'turn/interrupt': { threadId: CodexThreadId; turnId: CodexTurnId }
  'thread/backgroundTerminals/list': {
    threadId: CodexThreadId
    cursor?: string
  }
  'thread/backgroundTerminals/terminate': {
    threadId: CodexThreadId
    processId: string
  }
}

const userInputQuestionSchema = z.object({
  id: z.string().min(1),
  header: z.string(),
  question: z.string(),
  isOther: z.boolean().nullish(),
  isSecret: z.boolean().nullish(),
  options: z
    .array(
      z.object({ label: z.string().min(1), description: z.string().nullish() })
    )
    .nullish()
})

export type UserInputQuestion = z.infer<typeof userInputQuestionSchema>

const requestUserInputSchema = z.object({
  method: z.literal('item/tool/requestUserInput'),
  params: z.object({
    threadId: codexThreadIdSchema,
    turnId: codexTurnIdSchema,
    itemId: z.string().min(1),
    isBlocking: z.boolean(),
    questions: z.array(userInputQuestionSchema).min(1)
  })
})

export const dynamicToolRequestSchema = z.object({
  method: z.literal('item/tool/call'),
  params: z.object({
    threadId: codexThreadIdSchema,
    turnId: codexTurnIdSchema,
    callId: z.string().min(1),
    tool: z.string().min(1),
    arguments: jsonValueSchema
  })
})

// Always a reply, never an error: Codex hides an error's reason from the model.
// Recognize the method even when its params cannot be read.
export const isDynamicToolRequest = (
  method: string
): method is z.infer<typeof dynamicToolRequestSchema>['method'] =>
  method === dynamicToolRequestSchema.shape.method.value

export type DynamicToolReply =
  | {
      contentItems: [{ type: 'inputText'; text: string }]
      errorMessage?: never
      success: true
    }
  | { errorMessage: string; contentItems?: never; success: false }

// Approval requests both parsers read the same way, named so neither union
// depends on the other's order.
const permissionsApprovalSchema = z.object({
  method: z.literal('item/permissions/requestApproval'),
  params: z.object({
    threadId: codexThreadIdSchema,
    itemId: z.string().min(1),
    cwd: z.string(),
    permissions: jsonValueSchema
  })
})

const execCommandApprovalSchema = z.object({
  method: z.literal('execCommandApproval'),
  params: z.object({
    conversationId: codexThreadIdSchema,
    command: z.array(z.string()),
    cwd: z.string()
  })
})

const applyPatchApprovalSchema = z.object({
  method: z.literal('applyPatchApproval'),
  params: z.object({
    conversationId: codexThreadIdSchema,
    grantRoot: z.string().nullish()
  })
})

const elicitationRequestSchema = z.object({
  method: z.literal('mcpServer/elicitation/request'),
  params: z.object({
    threadId: codexThreadIdSchema,
    serverName: z.string()
  })
})

const approvalRequestSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('item/commandExecution/requestApproval'),
    params: z.object({
      threadId: codexThreadIdSchema,
      itemId: z.string().min(1),
      turnId: codexTurnIdSchema.optional(),
      approvalId: z.string().min(1).optional(),
      command: z.union([z.string(), z.array(z.string())]).nullish(),
      cwd: z.string().nullish(),
      reason: z.string().nullish(),
      kind: z.string().nullish(),
      environmentId: z.string().nullish(),
      networkApprovalContext: jsonValueSchema.nullish(),
      proposedNetworkPolicyAmendments: z.array(jsonValueSchema).nullish(),
      permissions: jsonValueSchema.nullish(),
      additionalPermissions: jsonValueSchema.nullish(),
      sandboxPolicy: jsonValueSchema.nullish(),
      escalation: jsonValueSchema.nullish(),
      requiresEscalation: z.boolean().nullish(),
      networkAccess: z.boolean().nullish(),
      proposedExecpolicyAmendment: z.array(z.string()).nullish(),
      availableDecisions: z.array(jsonValueSchema).nullish()
    })
  }),
  z.object({
    method: z.literal('item/fileChange/requestApproval'),
    params: z.object({
      threadId: codexThreadIdSchema,
      itemId: z.string().min(1),
      turnId: codexTurnIdSchema.optional(),
      reason: z.string().nullish(),
      grantRoot: z.string().nullish()
    })
  }),
  permissionsApprovalSchema,
  execCommandApprovalSchema,
  applyPatchApprovalSchema,
  elicitationRequestSchema
])

// Keep the pre-approval parser for hosts that have not opted in. Extra
// approval fields remain opaque there, exactly as before this capability.
export const codexLegacyServerRequestSchema = z.discriminatedUnion('method', [
  requestUserInputSchema,
  z.object({
    method: z.literal('item/commandExecution/requestApproval'),
    params: z.object({
      threadId: codexThreadIdSchema,
      itemId: z.string().min(1),
      command: z.string().nullish()
    })
  }),
  z.object({
    method: z.literal('item/fileChange/requestApproval'),
    params: z.object({
      threadId: codexThreadIdSchema,
      itemId: z.string().min(1),
      grantRoot: z.string().nullish()
    })
  }),
  permissionsApprovalSchema,
  execCommandApprovalSchema,
  applyPatchApprovalSchema,
  elicitationRequestSchema
])

/** A question or approval request Hyper answers. */
export const codexServerRequestSchema = z.discriminatedUnion('method', [
  requestUserInputSchema,
  ...approvalRequestSchema.options
])

export type CodexServerRequest = z.infer<typeof codexServerRequestSchema>

export type ApprovalRequest = z.infer<typeof approvalRequestSchema>

export type ApprovalMethod = ApprovalRequest['method']

export type UserInputRequest = z.infer<typeof requestUserInputSchema>

const questionAndApprovalMethods: ReadonlySet<string> = new Set(
  codexServerRequestSchema.options.map(option => option.shape.method.value)
)

/** Whether this is a question or approval method. */
export const isQuestionOrApprovalRequest = (
  method: string
): method is CodexServerRequest['method'] =>
  questionAndApprovalMethods.has(method)

export type UserInputReply = {
  answers: Record<string, { answers: string[] }>
}

/** How Hyper refuses each approval. Hyper never approves on the user's behalf. */
export const approvalReplies = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
  execCommandApproval: { decision: { denied: { rejection: 'declined' } } },
  applyPatchApproval: { decision: { denied: { rejection: 'declined' } } },
  'mcpServer/elicitation/request': { action: 'cancel' }
} as const satisfies Record<ApprovalMethod, JsonValue>

export type ApprovalReply = (typeof approvalReplies)[ApprovalMethod]

/** A decision Hyper sends for the user's answer to a Codex approval request. */
export type CodexDecision = 'accept' | 'decline' | 'cancel'

/** The reply that carries the user's answer to a Codex approval request. */
export type CodexDecisionReply = { decision: CodexDecision }

/** Every reply Hyper sends to a server request. */
export type ServerReply =
  | UserInputReply
  | ApprovalReply
  | CodexDecisionReply
  | DynamicToolReply

/** A frame Hyper sends to Codex. */
export type OutboundFrame =
  | { id: number; method: CodexMethod; params: CodexParams[CodexMethod] }
  | { method: 'initialized' }
  | { id: CodexRequestId; result: ServerReply }
  | { id: CodexRequestId; error: { code: number; message: string } }
