import { z } from 'zod'
import type {
  AccountLimits,
  HeldWorkKind,
  MessageRole
} from '../events/schema.js'
import type { vendorToolsSchema } from '../events/session-types.js'
import type { Catalogue } from './catalogue.js'
import type { VersionIssue } from './options.js'
import type {
  InstallStart,
  ResolvedProviderSetup,
  SignInRequest
} from './setup.js'

export type { ProviderStatus } from './options.js'
export { providerStatusSchema } from './options.js'

export type SignInOutcome = 'signed-in' | 'cancelled'

/** Where the user signs in: a link, and a code when the vendor shows one. */
export const signInNextSchema = z.enum(['open-link', 'show-code', 'in-browser'])

export type SignInNext = z.infer<typeof signInNextSchema>

export const signInLinkSchema = z.discriminatedUnion('next', [
  z.object({
    url: z.string().min(1),
    code: z.string().min(1).optional(),
    next: z.enum(['open-link', 'show-code']).optional()
  }),
  z.object({
    next: z.literal('in-browser'),
    url: z.string().min(1).optional(),
    code: z.never().optional()
  })
])

export type SignInLink = z.infer<typeof signInLinkSchema>

/** A sign-in that has started. `finished` resolves when it ends. */
export type SignIn =
  | (Extract<SignInLink, { url: string }> & {
      finished: Promise<SignInOutcome>
      /** Everything the vendor printed, as-is, once the sign-in ends. Given by a lane that runs a vendor command. */
      output?: Promise<string>
    })
  | (Extract<SignInLink, { next: 'in-browser' }> & {
      link: Promise<string | null>
      finished: Promise<SignInOutcome>
    })

export const signInResult = (input: {
  url: string
  code?: string
  next: 'open-link' | 'show-code'
  lane?: string | undefined
  finished: Promise<SignInOutcome>
  output?: Promise<string>
}): SignIn => ({
  url: input.url,
  ...(input.code === undefined ? {} : { code: input.code }),
  ...(input.lane === undefined ? {} : { next: input.next }),
  finished: input.finished,
  ...(input.output === undefined ? {} : { output: input.output })
})

/** An explicit update check; Cursor compares against the SDK Hyper can install. */
export type ProviderUpdate = {
  /** The installed version, or null if the provider did not report it. */
  current: string | null
  /** The latest version reported by this provider. */
  latest: string
  available: boolean
}
/** A provider must say when it cannot report updates; failed reads throw. */
export type UpdateEvidence =
  | { kind: 'not-reported' }
  | ({ kind: 'reported' } & ProviderUpdate)
/** Vendor account facts. A null method means the vendor did not name a known kind. */
export type AccountEvidence<Method extends string> =
  | { kind: 'missing' }
  | {
      kind: 'installed'
      version?: string | undefined
      issues?: readonly [VersionIssue, ...VersionIssue[]] | undefined
      signIn:
        | { kind: 'signed-out' }
        | {
            kind: 'signed-in'
            method: Method | null
            account: {
              plan: string | null
              email: string | null
              account?: string
            }
          }
    }
export type LimitsEvidence =
  | { kind: 'read'; limits: AccountLimits }
  | { kind: 'signed-out' }
  | { kind: 'not-installed' }
  | { kind: 'not-reported' }

/** A provider's account operations. */
export type ProviderAccount<Method extends string> = {
  /** A complete decision for every sign-in method the provider recognizes. */
  methods: Record<Method, 'supported' | 'unsupported'>
  read: (signal: AbortSignal) => Promise<AccountEvidence<Method>>
  checkForUpdate: (signal: AbortSignal) => Promise<UpdateEvidence>
  signIn: {
    start: (options: SignInRequest & { signal: AbortSignal }) => Promise<SignIn>
    cancel: () => Promise<void>
    /** Hand the running sign-in what its vendor asks for after the link. Written to the vendor as given; the vendor decides. */
    submit?: (inputs: Record<string, string>) => Promise<void>
  } | null
  limits: ((signal: AbortSignal) => Promise<LimitsEvidence>) | null
}

/** How a provider lists its models. */
export type ProviderModels = {
  catalogue: (options: {
    refresh?: boolean
    signal: AbortSignal
  }) => Promise<Catalogue>
}

export type HandoffSupport =
  | { readonly deliver: true; readonly inlineContext: boolean }
  | { readonly deliver: false; readonly inlineContext: false }

/**
 * `multiple`: one ask can hold several questions. `multiSelect`: a question
 * can take several options. `descriptions`: options can carry descriptions.
 * `text`: a question can take a typed answer.
 */
export type QuestionSupport =
  | false
  | {
      readonly multiple: boolean
      readonly multiSelect: boolean
      readonly descriptions: boolean
      readonly text: boolean
    }

/** Whether the harness can carry on a cut-off turn, by how that turn ended. */
export type ContinueTurnSupport =
  | false
  | {
      readonly afterStop: boolean
      readonly afterFailure: boolean
      readonly afterProcessLoss: boolean
    }

/**
 * What a provider can honour. Every field is required. There is no
 * default for a field the provider leaves out. `hostTools` is capability,
 * independent of the harness process.
 */
/**
 * `setStartsTurn`: setting a goal is a typed command, a turn of its own,
 * and the work happens in it. `acrossTurns`: while a goal is active the
 * harness starts turns by itself (recorded as `startedBy: vendor`).
 * `state`: the provider reports `goal.updated` and `goal.cleared`, and
 * `getSession().goal` reads them back. `pause`: `pauseGoal()` and
 * `resumeGoal()`. `tokenBudget`: `setGoal()` takes one.
 */
export type GoalSupport =
  | false
  | {
      readonly setStartsTurn: boolean
      readonly acrossTurns: boolean
      readonly state: boolean
      readonly pause: boolean
      readonly tokenBudget: boolean
    }

/** What a provider says its harness can do. Every field is required. */
export type ProviderSupport = {
  /**
   * Native option paths reserved by Hyper; absent when no carrier exists.
   * `wholeValueKeys` are options that hold protected paths and may still be
   * given as one value that is not an object, such as a file path. The
   * provider refuses the start when it has to write a protected path into one.
   */
  readonly harnessOptions?: {
    readonly protectedKeys: readonly string[]
    readonly wholeValueKeys?: readonly string[]
  }

  /** Images accepted in prompts; steer and path support are provider-specific. */
  readonly images?: {
    readonly steer: boolean
    readonly paths?: boolean
    /**
     * The roles whose messages may carry images. Absent means every role in
     * `messageRoles`. A message of another role with images is refused
     * before anything is recorded.
     */
    readonly roles?: readonly MessageRole[]
  }

  /**
   * Images in tool results; false when the provider never puts one on a
   * `tool.completed`. `hostTools`: the harness passes an image a host tool
   * returns to the model as an image; whether a given model can see it is
   * not Hyper's fact. A fact for consumers, not a check: Hyper sends the
   * image either way.
   */
  readonly toolImages: false | { readonly hostTools: boolean }

  /**
   * Pages an MCP server declares for its tools (MCP Apps), or false when the
   * provider never carries them. Otherwise a tool call's `tool.completed`
   * carries the declared `page`, and `readResource` and `callTool` say
   * whether the harness can read a server's resource and call a server's
   * tool for the consumer, with no turn. A fact for consumers, not a check.
   */
  readonly toolUi:
    | false
    | { readonly readResource: boolean; readonly callTool: boolean }

  /** True when a live or stored session can switch to another model. */
  readonly changeModel: boolean
  /**
   * `inlineContext`: a new session's first turn carries the session's
   * `appendSystemPrompt` in front of its text, because the vendor takes
   * that context only inline. A handoff delivered as that first turn
   * reaches the model as context, a blank line, then the handoff.
   * Required, and true only together with `deliver`.
   */
  readonly handoff: HandoffSupport
  readonly fork: {
    readonly latest: boolean
    readonly throughTurn: boolean
    readonly ephemeral: boolean
  }
  /**
   * `fixed`: a session keeps the tools it started with. This is the
   * provider's capability. A socket that is down does not flip it to false.
   */
  readonly hostTools: false | 'changeable' | 'fixed'
  /**
   * True when the vendor can start a turn on its own, with no prompt from
   * the session manager, and the provider records each one as a
   * `turn.started` with `startedBy: { kind: 'vendor' }`. A fact for
   * consumers, not a check: the manager refuses no such turn. Some vendors
   * do it only while a run the consumer started is still going (Cursor,
   * continuing a goal), never from idle. Such a turn is a running turn like any other: a
   * message sent with `queue: false` steers or interrupts it, Stop stops it, and another
   * sender's message is delivered as during any turn.
   */
  readonly vendorTurns: boolean
  /**
   * The work the harness holds outside the turn being watched (see
   * `HeldWork`). False: the harness holds none an app can see.
   * - `kinds`: what it reports as `work.changed` / `work.ended`.
   * - `list`: the kinds the harness can be asked for now; `listWork` reads
   *   the others from the session's own record.
   * - `cancel`: the kinds its own cancel reaches.
   * - `cancelAll`: the harness's only control is "cancel everything"
   *   (`cancelAllWork`).
   * - `readOutput`: it gives a task's output on request.
   * - `queuedControls`: its own controls for queued messages.
   * - `survivesRestart`: what the harness keeps when its agent restarts.
   * - `resumesOnReopen`: reopening the session can start held work by
   *   itself (a schedule, a queued message, a goal).
   * Facts for consumers, not checks; a call the harness refuses throws.
   */
  readonly work:
    | false
    | {
        readonly kinds: readonly HeldWorkKind[]
        readonly list: readonly HeldWorkKind[]
        readonly cancel: readonly HeldWorkKind[]
        readonly cancelAll: boolean
        readonly readOutput: boolean
        readonly queuedControls: readonly ('reorder' | 'edit' | 'start')[]
        readonly survivesRestart: readonly HeldWorkKind[]
        readonly resumesOnReopen: boolean
      }
  /**
   * True when the harness itself sends a diff of what a turn changed and
   * the provider passes it on as `turn.diff`. False: no `turn.diff` is
   * ever written. A provider never builds one from edits or snapshots.
   */
  readonly turnDiff: boolean
  /**
   * Whether the harness can carry on a cut-off turn with no new message
   * (`continueTurn()`), by how that turn ended: Stop, a failure, or the
   * loss of the harness process. False: it has no such path. True for an
   * ending means the path exists, not that every such turn can be
   * continued; the harness can still refuse.
   */
  readonly continueTurn: ContinueTurnSupport
  /**
   * Where a `limit-reached` failure's `resetsAt` comes from. `exact`: the
   * harness gives the instant. `derived`: read from the harness's own words
   * about this refusal (a clock time or a duration). `none`: in the forms
   * seen the harness never says, so `resetsAt` is null and `planLimits()`
   * may know; a time the harness does give is still passed on. A fact for
   * consumers, not a check: each failure's `resetsAt` is the truth.
   */
  readonly limitReset: 'exact' | 'derived' | 'none'
  /**
   * What the harness's questions can hold, or false when it never asks one.
   * Facts for consumers, not checks: each `question` event is the truth. A
   * session that turns its question tool off (`vendorTools.questions: 'off'`)
   * asks none.
   */
  readonly questions: QuestionSupport
  /**
   * True when some of the harness's decline choices can carry a note to the
   * model. A fact for consumers, not a check: each choice's `takesNote` is
   * the truth for its request.
   */
  readonly approvalNotes: boolean
  /**
   * The roles a message sent to a live session may take, as the harness
   * accepts them. A role not listed is refused before anything is recorded.
   */
  readonly messageRoles: readonly MessageRole[]
  /**
   * The harness's own compaction, asked for with `compact()`, or false when
   * the provider can't ask for it. `instructions`: the harness takes a text
   * on what to keep. `whileTurnRuns`: what a request does during a running
   * turn. `waits`: the harness holds it and compacts after the turn.
   * `refused`: the call is refused and nothing is sent. `joins`: the
   * harness compacts at once, inside the running turn: the compaction's
   * events go on that turn and the call resolves when the compaction ends.
   */
  readonly compaction:
    | false
    | {
        readonly instructions: boolean
        readonly whileTurnRuns: 'waits' | 'refused' | 'joins'
      }
  /**
   * The harness's goals (`setGoal()` and the rest), or false when the
   * provider can't set one. Facts for consumers, not checks.
   */
  readonly goals: GoalSupport
  /**
   * True when the harness runs its own commands or skills from a message's
   * text, in whatever form it takes them: `/name …`, or `$name` for a Codex
   * skill. False: a command typed as a message reaches the model as words.
   * The provider's `startsCommand` states the rule for text that must be
   * sent as a turn of its own; Codex has none, since `$name` works anywhere
   * in the text. Each listed command's `invoke` is the text that runs it.
   */
  readonly commandsFromText: boolean
  /**
   * False when the harness lists no commands or skills. Otherwise
   * `withoutSession` says whether a folder's list can be read with no
   * session, without creating a conversation in the harness.
   */
  readonly commands: false | { readonly withoutSession: boolean }
  readonly vendorTools: {
    /** False: a session keeps the choices it started with. */
    readonly changeable: boolean
    readonly helpers: readonly z.output<typeof vendorToolsSchema>['helpers'][]
    readonly questions: readonly z.output<
      typeof vendorToolsSchema
    >['questions'][]
    readonly memory?: readonly ('leave' | 'off')[]
  }
}

/** Options for a built-in provider. */
export type ProviderOptions = {
  /** The harness's executable, instead of the one Hyper finds. */
  executable?: string
  /** The harness's home folder, where the harness allows another one. */
  home?: string
  /**
   * Where the provider keeps its own files. Claude and Cursor install their
   * vendor's SDK here. Use the session manager's data folder.
   */
  dataDirectory?: string
  /** The app using Hyper, named to the vendor. */
  clientName: string
}

/** Account, models and setup shared by the harness services. */
export type Provider = {
  id: string
  displayName: string
  company: string
  setup: ResolvedProviderSetup
  models: ProviderModels
  stopEverything(): Promise<void>
  settleSetup?: () => Promise<ResolvedProviderSetup>
  install(options?: { signal?: AbortSignal }): Promise<InstallStart>
  cancelInstall(input: { runId: string }): Promise<void>
  account: ProviderAccount<string>
}

export type ProviderSessionInput = {
  vendorTools: z.output<typeof vendorToolsSchema>
}
