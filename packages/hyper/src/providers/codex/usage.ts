import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { jsonValueSchema } from '../../events/json.js'
import type {
  AccountLimits,
  AccountLimitWindow,
  UsageModelShare,
  UsageTokens,
  usageContextSchema
} from '../../events/schema.js'
import { HyperFailure, unreachable } from '../../failure.js'
import {
  addModelTotal,
  type ModelBreakdown,
  type ModelTotal,
  modelBreakdown
} from '../../usage/by-model.js'
import { mergeLimitWindows } from '../../usage/limits.js'
import { estimateCostUsd } from '../../usage/prices.js'
import {
  addTokens,
  checkTokenIdentity,
  emptyTokens,
  type TokenIdentityClause
} from '../../usage/tokens.js'
import { codexPrices } from './prices.js'

type UsageContext = z.infer<typeof usageContextSchema>

/**
 * Codex `TokenUsageBreakdown`. `inputTokens` already includes cached
 * tokens. `reasoningOutputTokens` is already inside `outputTokens`.
 * `totalTokens` is `inputTokens + outputTokens`. `cacheWriteInputTokens`
 * is optional and defaults to 0 in the vendor schema; an omitted count
 * stays null here rather than being invented.
 */
const tokenBreakdownSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheWriteInputTokens: z.number().int().nonnegative().nullish(),
  outputTokens: z.number().int().nonnegative(),
  reasoningOutputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative()
})

type TokenBreakdown = z.infer<typeof tokenBreakdownSchema>

/**
 * `thread/tokenUsage/updated`'s `tokenUsage` object. `last` is the newest
 * model call. `total` is the thread's cumulative counter and is used only
 * to tell a repeated frame from a new call. `modelContextWindow` is the
 * window the vendor reported for the model that answered.
 */
export const threadTokenUsageBodySchema = z.object({
  last: tokenBreakdownSchema,
  total: tokenBreakdownSchema,
  modelContextWindow: z.number().int().nonnegative().nullish()
})

export type ThreadTokenUsageBody = z.infer<typeof threadTokenUsageBodySchema>

const finiteOrNull = z.number().finite().nullable().optional().catch(null)

/**
 * One Codex rate-limit window. `usedPercent` is points of the window
 * used and is not capped. `resetsAt` is unix seconds. Absent and null
 * are both "the vendor did not give a number".
 */
const rateLimitWindowSchema = z.looseObject({
  usedPercent: finiteOrNull,
  resetsAt: finiteOrNull,
  windowDurationMins: finiteOrNull
})

type RateLimitWindow = z.infer<typeof rateLimitWindowSchema>

/**
 * The account snapshot Codex pushes and returns inside
 * `account/rateLimits/read`. Only `primary` and `secondary` are quota
 * windows. `limitId` names the quota bucket; a bucket other than the
 * main `codex` bucket must not replace that pair.
 *
 * `rateLimitReachedType` and `spendControlReached` are the vendor's
 * names. A null on the sparse push means the value was not in that
 * push, not that the stop cleared.
 */
const rateLimitSnapshotSchema = z.looseObject({
  planType: z.string().nullable().optional().catch(null),
  limitId: z.string().nullable().optional().catch(null),
  limitName: z.string().nullable().optional().catch(null),
  individualLimit: z
    .looseObject({
      limit: z.string(),
      remainingPercent: z.number(),
      resetsAt: z.number()
    })
    .nullable()
    .optional()
    .catch(null),
  primary: rateLimitWindowSchema.nullable().optional().catch(null),
  secondary: rateLimitWindowSchema.nullable().optional().catch(null),
  rateLimitReachedType: z.string().nullable().optional().catch(null),
  spendControlReached: z.boolean().nullable().optional().catch(null),
  credits: z
    .looseObject({
      hasCredits: z.boolean().nullable().optional().catch(null),
      unlimited: z.boolean().nullable().optional().catch(null),
      balance: z.string().nullable().optional().catch(null)
    })
    .nullable()
    .optional()
    .catch(null)
})

type RateLimitSnapshot = z.infer<typeof rateLimitSnapshotSchema>

/**
 * Params of `account/rateLimits/updated` and the body of
 * `account/rateLimits/read`. `ordinaryUsageAllowed` is only on the read.
 * Null means the vendor did not say; a client must not infer it from a
 * percent.
 */
export const accountRateLimitsSchema = z.looseObject({
  rateLimits: rateLimitSnapshotSchema.catch({}),
  ordinaryUsageAllowed: z.boolean().nullable().optional().catch(null),
  rateLimitsByLimitId: z
    .record(z.string(), rateLimitSnapshotSchema.nullable().catch(null))
    .nullable()
    .optional()
    .catch(null)
})

export type AccountRateLimits = z.infer<typeof accountRateLimitsSchema>

/**
 * The first counted frame that broke one shared identity clause, as
 * Codex sent it. One clause is reported once per turn. The counts are
 * not repaired. Folding uses `checkTokenIdentity`'s tokens: `reasoning`
 * is null when, and only when, it exceeds `output`.
 */
type IdentityFault = { readonly check: TokenIdentityClause } & Readonly<
  Omit<TokenBreakdown, 'cacheWriteInputTokens'>
>

export type CountedUsage = {
  /** Parent-thread cumulative totals already folded. Not a child thread's. */
  seenTotals: ReadonlySet<number>
  /**
   * Per child thread, the cumulative totals folded onto this turn. A
   * child's total is not comparable to the parent's. This is the turn's
   * record of which helpers it has heard. A helper can be re-claimed by a
   * later turn, so the caller also keeps the child's totals across turns
   * and does not pass a frame already folded on another turn.
   */
  childSeen: ReadonlyMap<string, ReadonlySet<number>>
  tokens: UsageTokens
  /** The parent thread's last call. Child frames do not write this. */
  context: UsageContext
  /**
   * The model that will serve the next parent request, and the model the
   * usage event names. A reroute changes it for later requests only.
   */
  model: string | null
  /**
   * Sum of each folded request priced at the model that served it.
   * Null when no request has been priced, or when one of them could not
   * be priced. Never a reprice of the whole bag at the latest model.
   */
  costUsd: number | null
  /** A folded request had no price. Later requests must not fill one in. */
  unpriced: boolean
  /** Identity clauses already written for this turn. */
  reportedIdentity: ReadonlySet<TokenIdentityClause>
  /**
   * Running totals per model, one entry per model in first-seen order.
   * Each request is added under the model it was priced at. Codex sends
   * no per-model map on `thread/tokenUsage/updated`; each frame is one
   * request. Grows with models, not requests.
   */
  models: readonly ModelTotal[]
}

/** A turn this process has adopted and has not yet counted a frame for. */
export const emptyUsage = (): CountedUsage => ({
  seenTotals: new Set(),
  childSeen: new Map(),
  tokens: emptyTokens(),
  context: { used: null, limit: null },
  model: null,
  costUsd: null,
  unpriced: false,
  reportedIdentity: new Set(),
  models: []
})

/**
 * One model call's counts. `input` is `inputTokens` because that field
 * already includes cached tokens. `cachedRead` is `cachedInputTokens`.
 * `cacheCreation` is `cacheWriteInputTokens` when Codex sent it, and null
 * when it did not. Codex's breakdown has no 12-hour cache-write count, so
 * `cacheCreationExtended` is omitted and the standard write rate applies.
 * `output` is `outputTokens`, which already includes reasoning, so
 * `reasoning` (`reasoningOutputTokens`) is recorded beside it and is not
 * added again. `total` is `totalTokens`, the vendor's own input-plus-output,
 * not a sum Hyper recomputes.
 */
const tokensFromBreakdown = (row: TokenBreakdown): UsageTokens => ({
  input: row.inputTokens,
  cachedRead: row.cachedInputTokens,
  cacheCreation: row.cacheWriteInputTokens ?? null,
  output: row.outputTokens,
  reasoning: row.reasoningOutputTokens,
  total: row.totalTokens
})

/**
 * `last`, checked by the shared identity. The cumulative `total` is only
 * a repeat marker and is not checked.
 *
 * An omitted cache-write count is 0 for the check, which is the vendor
 * schema's default and the same substitution the price uses. The stored
 * count stays null. Every other number is the vendor's, except
 * `reasoning`, which the helper nulls when it exceeds `output`.
 */
const countedFrom = (
  row: TokenBreakdown
): { tokens: UsageTokens; identity: readonly IdentityFault[] } => {
  const vendor = tokensFromBreakdown(row)
  const checked = checkTokenIdentity({
    ...vendor,
    cacheCreation: vendor.cacheCreation ?? 0
  })
  return {
    tokens: { ...checked.tokens, cacheCreation: vendor.cacheCreation },
    identity: checked.clauses.map(check => ({
      check,
      inputTokens: row.inputTokens,
      cachedInputTokens: row.cachedInputTokens,
      outputTokens: row.outputTokens,
      reasoningOutputTokens: row.reasoningOutputTokens,
      totalTokens: row.totalTokens
    }))
  }
}

/**
 * Which request a frame is. `childThreadId` null is the parent thread.
 * A child dedupes on its own cumulative total and does not replace
 * `context`. `model` is the model that served this request, not the
 * model the turn ends on.
 */
export type UsageTarget = {
  readonly model: string
  readonly childThreadId: string | null
}

/** What one folded frame yields: the turn's new usage and the identity faults it newly raised. */
type CountedFrame = {
  readonly usage: CountedUsage
  readonly identity: readonly IdentityFault[]
}

const childMarkers = (
  seen: ReadonlyMap<string, ReadonlySet<number>>,
  threadId: string
): ReadonlySet<number> => seen.get(threadId) ?? new Set<number>()

const rememberChild = (
  seen: ReadonlyMap<string, ReadonlySet<number>>,
  threadId: string,
  marker: number
): ReadonlyMap<string, ReadonlySet<number>> => {
  const next = new Map(seen)
  next.set(threadId, new Set([...childMarkers(seen, threadId), marker]))
  return next
}

/**
 * Fold one `thread/tokenUsage/updated` frame into the turn.
 *
 * Returns null when this thread's `total.totalTokens` was already
 * counted: the frame has no per-request id, and a repeated cumulative
 * total is the same call delivered twice. Otherwise adds `last` only.
 * `reasoning` is null when it exceeds `output`. Every other count stays
 * as Codex sent it. The cumulative `total` is not a delta against an
 * earlier turn, and it is not the number recorded. A child's total is
 * not the parent's.
 *
 * For a parent frame, `context.used` is this frame's `last.totalTokens`
 * and `context.limit` is `modelContextWindow`. A missing window stays
 * null. A child frame leaves `context` as the parent's last call.
 *
 * Cost adds this request's price at `target.model`. It does not reprice
 * requests already folded.
 *
 * `identity` is each shared clause `last` fails, the first time that
 * clause fails on this turn. A later frame that fails the same clause
 * adds nothing.
 */
export const countUsage = (
  current: CountedUsage | null,
  frame: ThreadTokenUsageBody,
  target: UsageTarget
): CountedFrame | null => {
  const marker = frame.total.totalTokens
  const base = current ?? emptyUsage()
  const childThreadId = target.childThreadId
  const seen =
    childThreadId === null
      ? base.seenTotals
      : childMarkers(base.childSeen, childThreadId)
  if (seen.has(marker)) return null
  const checked = countedFrom(frame.last)
  const slice = pricedCost(target.model, checked.tokens)
  const identity = checked.identity.filter(
    item => !base.reportedIdentity.has(item.check)
  )
  const window = frame.modelContextWindow
  const context =
    childThreadId === null
      ? {
          used: frame.last.totalTokens,
          limit: window === undefined || window === null ? null : window
        }
      : base.context
  return {
    usage: {
      seenTotals:
        childThreadId === null
          ? new Set([...base.seenTotals, marker])
          : base.seenTotals,
      childSeen:
        childThreadId === null
          ? base.childSeen
          : rememberChild(base.childSeen, childThreadId, marker),
      tokens: addTokens(base.tokens, checked.tokens),
      context,
      model: base.model,
      costUsd:
        base.unpriced || slice === null
          ? null
          : (base.costUsd ?? 0) + slice.usd,
      unpriced: base.unpriced || slice === null,
      reportedIdentity: new Set<TokenIdentityClause>([
        ...base.reportedIdentity,
        ...checked.identity.map(item => item.check)
      ]),
      models: addModelTotal(base.models, {
        model: target.model,
        tokens: checked.tokens,
        costUsd: slice === null ? null : slice.usd
      })
    },
    identity
  }
}

/**
 * Remember the model a reroute named. Later requests price at this
 * model. Requests already folded keep the price they were given.
 */
export const withModel = (
  current: CountedUsage | null,
  model: string
): CountedUsage => {
  const base = current ?? emptyUsage()
  return { ...base, model }
}

/** A price Hyper estimated. Codex never receives a vendor dollar figure. */
type UsageCost = { usd: number; source: 'estimate' } | null

/** The running per-request estimate. Not a reprice at the final model. */
export const usagePrice = (usage: CountedUsage): UsageCost =>
  usage.costUsd === null ? null : { usd: usage.costUsd, source: 'estimate' }

/** Why a turn's `byModel` was omitted, as the diagnostic names it. */
export type UsageByModelProblem =
  | 'codex.usage.unnamed-model'
  | 'codex.usage.by-model-mismatch'

/**
 * A turn's `byModel`, and the problem that omitted it. A turn missing
 * helper tokens skips byModel entirely: its incomplete mask is not the
 * sum of the per-model totals and is not a mismatch. A blank model is a
 * request priced at an empty session model, not a sum gap, so it gets
 * its own name. `tokens` is the unmasked turn sum.
 */
export const usageByModel = (input: {
  missing: boolean
  tokens: UsageTokens
  cost: UsageCost
  models: readonly ModelTotal[]
}): {
  byModel: UsageModelShare[] | undefined
  problem: UsageByModelProblem | null
} => {
  if (input.missing) return { byModel: undefined, problem: null }
  const breakdown: ModelBreakdown = modelBreakdown({
    tokens: input.tokens,
    cost: input.cost,
    models: input.models
  })
  switch (breakdown.status) {
    case 'omit':
      return { byModel: undefined, problem: null }
    case 'ready':
      return { byModel: breakdown.entries, problem: null }
    case 'unnamed-model':
      return { byModel: undefined, problem: 'codex.usage.unnamed-model' }
    case 'mismatch':
      return { byModel: undefined, problem: 'codex.usage.by-model-mismatch' }
    default:
      return unreachable(breakdown)
  }
}

/**
 * A turn that is missing helper tokens. `total` is null, and so is
 * `input` or `output`, which is the summary's incomplete turn: it will
 * not rebuild a total as `input + output` and call the turn complete.
 * One of those two stays when it is non-zero so the event still exists.
 * Null is unknown, the same convention as an omitted Grok count. The
 * in-memory sum is not changed; a later frame can still emit the whole
 * turn. Cost is the caller's to clear: a price that omits a helper is
 * not the turn's price.
 *
 * The caller emits nothing when `isUsageEmpty` is true of the result.
 * Nulling `total` and the only non-zero side of input/output can leave
 * an all-null, all-zero bag, and the schema rejects that bag.
 */
export const incompleteTokens = (tokens: UsageTokens): UsageTokens => {
  const keepOutput = tokens.output !== null && tokens.output !== 0
  return {
    ...tokens,
    input: keepOutput ? null : tokens.input,
    output: keepOutput ? tokens.output : null,
    total: null
  }
}

/**
 * API list price for one request. Codex sends no dollar figure, so this
 * is the only cost, and only for a request that sent counts.
 *
 * An omitted cache-write count is priced as 0: the vendor schema's
 * default is 0, and the shared price table refuses an OpenAI row whose
 * write rate has a null count. The stored token stays null. No extended
 * write count is passed, so the standard write rate applies. Null when
 * the model is not in the table or a count the row needs is null.
 */
const pricedCost = (model: string, tokens: UsageTokens): UsageCost => {
  const usd = estimateCostUsd({
    prices: codexPrices.rows,
    model,
    tokens: { ...tokens, cacheCreation: tokens.cacheCreation ?? 0 }
  })
  if (usd === null) return null
  return { usd, source: 'estimate' }
}

/**
 * A stop the vendor reported, with the time that report was read.
 * `status` is the vendor's own word: `rateLimitReachedType`'s value,
 * `spendControlReached`, or `ordinaryUsageAllowed`.
 */
type HeldStop = {
  readonly status: string
  readonly fetchedAt: number
}

type QuotaName = 'primary' | 'secondary'

const quotaNames: readonly QuotaName[] = ['primary', 'secondary']

/**
 * The last account snapshot. Quota windows are the shared shape.
 * `mergeLimitWindows` keeps a window the push omits, including that
 * window's `fetchedAt`, and stamps `now` on a window the push names.
 * A stop is held beside those windows and is not a percent read off
 * `credits`.
 */
export type HeldLimits = {
  readonly plan: string | null
  readonly credits?: {
    available: boolean | null
    unlimited: boolean | null
    balance: string | null
    fetchedAt: number | null
  } | null
  readonly windows: readonly AccountLimitWindow[]
  readonly reached: HeldStop | null
  readonly spendControl: HeldStop | null
  readonly ordinaryUsage: HeldStop | null
}

type MergeMode = 'full' | 'partial'

/**
 * The quota bucket this snapshot belongs to. Absent, blank, and `codex`
 * are the main bucket. Any other id must not replace that pair.
 */
export const isCodexBucket = (limitId: string | null | undefined): boolean =>
  limitId === undefined ||
  limitId === null ||
  limitId.length === 0 ||
  limitId === 'codex'

const planText = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

const mergePlan = (
  mode: MergeMode,
  incoming: string | null | undefined,
  previous: string | null
): string | null => {
  const text = planText(incoming)
  if (text !== null) return text
  if (incoming === undefined || mode === 'partial') return previous
  return null
}

/**
 * A number the vendor actually sent. Null and absent do not clear a
 * partial snapshot: Codex says a null in a rolling update is "not
 * available", not "reset this". A full read does clear.
 */
const kept = (
  mode: MergeMode,
  incoming: number | null | undefined,
  previous: number | null
): number | null => {
  if (typeof incoming === 'number') return incoming
  if (mode === 'partial') return previous
  return null
}

/** Points used. Negative is not a percent; it is treated as absent. Uncapped. */
const readPercent = (
  value: number | null | undefined
): number | null | undefined => {
  if (value === undefined || value === null) return value
  if (value < 0) return null
  return value
}

/**
 * `resetsAt` is unix seconds. The shared event stores unix milliseconds.
 * Anything that is not a safe whole number of seconds stays absent.
 */
const readResetsAt = (
  seconds: number | null | undefined
): number | null | undefined => {
  if (seconds === undefined || seconds === null) return seconds
  if (!Number.isSafeInteger(seconds) || seconds < 0) return null
  const ms = seconds * 1000
  if (!Number.isSafeInteger(ms)) return null
  return ms
}

const readMinutes = (
  value: number | null | undefined
): number | null | undefined => {
  if (value === undefined || value === null) return value
  if (!Number.isSafeInteger(value) || value < 0) return null
  return value
}

const windowNamed = (
  windows: readonly AccountLimitWindow[],
  name: string
): AccountLimitWindow | null =>
  windows.find(window => window.name === name) ?? null

/**
 * One quota window the snapshot actually named. Null and absent are not
 * in the push: `mergeLimitWindows` then keeps the previous window.
 * Inside a window that is present, a null field on a partial push keeps
 * the previous number. `fetchedAt` here is replaced by that merge.
 */
const pushWindow = (
  name: QuotaName,
  previous: AccountLimitWindow | null,
  incoming: RateLimitWindow | null | undefined,
  now: number,
  mode: MergeMode
): AccountLimitWindow | null => {
  if (incoming === undefined || incoming === null) return null
  return {
    name,
    label: null,
    model: null,
    usedPercent: kept(
      mode,
      readPercent(incoming.usedPercent),
      previous?.usedPercent ?? null
    ),
    resetsAt: kept(
      mode,
      readResetsAt(incoming.resetsAt),
      previous?.resetsAt ?? null
    ),
    windowMinutes: kept(
      mode,
      readMinutes(incoming.windowDurationMins),
      previous?.windowMinutes ?? null
    ),
    status: null,
    fetchedAt: now
  }
}

const underFull = (window: RateLimitWindow | null | undefined): boolean => {
  const percent = window?.usedPercent
  return typeof percent === 'number' && percent >= 0 && percent < 100
}

/**
 * Codex `ServerNotification__RateLimitReachedType`. Checked against
 * the generated schema: one quota value, two credit values, two
 * workspace values. A string outside this set is a future vendor
 * value. It is not a quota stop.
 */
type RateLimitReachedType =
  | 'rate_limit_reached'
  | 'workspace_owner_credits_depleted'
  | 'workspace_member_credits_depleted'
  | 'workspace_owner_usage_limit_reached'
  | 'workspace_member_usage_limit_reached'

const knownReached = (status: string): RateLimitReachedType | null => {
  switch (status) {
    case 'rate_limit_reached':
    case 'workspace_owner_credits_depleted':
    case 'workspace_member_credits_depleted':
    case 'workspace_owner_usage_limit_reached':
    case 'workspace_member_usage_limit_reached':
      return status
    default:
      return null
  }
}

/**
 * The primary/secondary quota limit. Credit, workspace, and any
 * unknown reached-type are not this stop, so a quota window cannot
 * clear them or lend them its `resetsAt`.
 */
const isQuotaStop = (status: string): status is 'rate_limit_reached' =>
  knownReached(status) === 'rate_limit_reached'

/**
 * A `codex` push that names both quota windows under 100 and sends no
 * reached-type. That ends a held `rate_limit_reached` stop, because
 * those two windows are that stop's own. A credit, workspace, or
 * unknown reached-type stays. A blank or null reached-type on the
 * push is still "not in this push" for every other stop.
 */
const quotaClear = (
  snapshot: RateLimitSnapshot,
  held: HeldStop | null
): boolean => {
  const reached = snapshot.rateLimitReachedType
  return (
    held !== null &&
    isQuotaStop(held.status) &&
    isCodexBucket(snapshot.limitId) &&
    underFull(snapshot.primary) &&
    underFull(snapshot.secondary) &&
    (reached === undefined || reached === null || reached.trim().length === 0)
  )
}

const emptyHeld = (): HeldLimits => ({
  plan: null,
  windows: [],
  reached: null,
  spendControl: null,
  ordinaryUsage: null
})

/**
 * `rateLimitReachedType`. A non-blank value is the stop. On a partial
 * push, null, blank, and omission keep the previous stop: null means
 * the value was not in that push. `quotaClear` is the one omission
 * that ends a stop, and only a held quota stop. A full read with no
 * non-blank reached-type clears whatever was held. That omission is
 * the vendor's whole snapshot.
 */
const mergeReached = (
  mode: MergeMode,
  snapshot: RateLimitSnapshot,
  previous: HeldStop | null,
  now: number
): HeldStop | null => {
  const incoming = snapshot.rateLimitReachedType
  if (typeof incoming === 'string' && incoming.trim().length > 0) {
    return { status: incoming.trim(), fetchedAt: now }
  }
  if (mode === 'full') return null
  if (quotaClear(snapshot, previous)) return null
  return previous
}

/**
 * `spendControlReached`. True is the stop. False clears it. Null on a
 * partial push is unavailable and keeps the previous value.
 */
const mergeSpend = (
  mode: MergeMode,
  incoming: boolean | null | undefined,
  previous: HeldStop | null,
  now: number
): HeldStop | null => {
  if (incoming === true) {
    return { status: 'spendControlReached', fetchedAt: now }
  }
  if (incoming === false) return null
  if (mode === 'partial') return previous
  return null
}

/**
 * `ordinaryUsageAllowed`. False is the stop. True clears it. Null on a
 * partial push is unavailable and keeps the previous value. The percent
 * is not a substitute for this flag.
 */
const mergeOrdinary = (
  mode: MergeMode,
  incoming: boolean | null | undefined,
  previous: HeldStop | null,
  now: number
): HeldStop | null => {
  if (incoming === false) {
    return { status: 'ordinaryUsageAllowed', fetchedAt: now }
  }
  if (incoming === true) return null
  if (mode === 'partial') return previous
  return null
}

const bucketWindows = (
  snapshot: RateLimitSnapshot,
  previous: readonly AccountLimitWindow[],
  now: number,
  mode: MergeMode
): AccountLimitWindow[] => {
  const id = snapshot.limitId ?? 'codex'
  const prefix = isCodexBucket(id) ? '' : `${id}:`
  const label = prefix
    ? snapshot.limitName
      ? { text: snapshot.limitName }
      : (windowNamed(previous, `${prefix}primary`)?.label ??
        windowNamed(previous, `${prefix}secondary`)?.label ?? { text: id })
    : null
  const windows = quotaNames.flatMap(name => {
    const key = `${prefix}${name}`
    const item = pushWindow(
      name,
      windowNamed(previous, key),
      snapshot[name],
      now,
      mode
    )
    return item === null ? [] : [{ ...item, name: key, label }]
  })
  const individual = snapshot.individualLimit
  if (
    individual &&
    individual.limit !== 'unlimited' &&
    Number.isFinite(Number(individual.limit)) &&
    individual.remainingPercent >= 0 &&
    individual.remainingPercent <= 100
  ) {
    windows.push({
      name: `${prefix}individual`,
      label,
      model: null,
      usedPercent: 100 - individual.remainingPercent,
      resetsAt: readResetsAt(individual.resetsAt) ?? null,
      windowMinutes: null,
      status: null,
      fetchedAt: now
    })
  }
  return windows
}

const withoutUnlimited = (
  windows: readonly AccountLimitWindow[],
  snapshot: RateLimitSnapshot
): readonly AccountLimitWindow[] => {
  if (snapshot.individualLimit?.limit !== 'unlimited') return windows
  const id = snapshot.limitId ?? 'codex'
  const key = `${isCodexBucket(id) ? '' : `${id}:`}individual`
  return windows.filter(window => window.name !== key)
}

/**
 * A snapshot for a quota bucket other than `codex`. It must not replace
 * the codex windows. A stop on that body still counts: the percent is not
 * the stop. Null when nothing is held and no stop applies; the same
 * `held` reference when no stop changed.
 */
const mergeOtherBucket = (
  held: HeldLimits | null,
  body: AccountRateLimits,
  now: number,
  mode: MergeMode
): HeldLimits | null => {
  const snapshot = body.rateLimits
  const previous = held ?? emptyHeld()
  const base = withoutUnlimited(previous.windows, snapshot)
  const incoming = bucketWindows(snapshot, base, now, mode)
  const reached = mergeReached(mode, snapshot, previous.reached, now)
  const spendControl = mergeSpend(
    mode,
    snapshot.spendControlReached,
    previous.spendControl,
    now
  )
  const ordinaryUsage = mergeOrdinary(
    mode,
    body.ordinaryUsageAllowed,
    previous.ordinaryUsage,
    now
  )
  if (
    held === null &&
    incoming.length === 0 &&
    reached === null &&
    spendControl === null &&
    ordinaryUsage === null
  ) {
    return null
  }
  if (
    held !== null &&
    incoming.length === 0 &&
    base === previous.windows &&
    reached === held.reached &&
    spendControl === held.spendControl &&
    ordinaryUsage === held.ordinaryUsage
  ) {
    return held
  }
  return {
    ...previous,
    windows: mergeLimitWindows(base, incoming, now),
    reached,
    spendControl,
    ordinaryUsage
  }
}

/**
 * Merge one Codex snapshot.
 *
 * `full` is `account/rateLimits/read`: quota windows start empty, so a
 * window the read did not send is gone. `partial` is
 * `account/rateLimits/updated`: `mergeLimitWindows` keeps a window or a
 * stop the push did not include, including its `fetchedAt`. A null
 * `secondary` or `resetsAt` on a push does not blank a value the read
 * already stored. A `limitId` other than `codex` is a different quota
 * bucket and does not replace that pair. `ordinaryUsageAllowed` still
 * applies, because it is account-level and not a field of the bucket.
 * Returns the same `held` reference when nothing was applied.
 */
export const mergeRateLimits = (
  held: HeldLimits | null,
  body: AccountRateLimits,
  now: number,
  mode: MergeMode
): HeldLimits | null => {
  if (mode === 'full' && body.rateLimitsByLimitId) {
    const main = body.rateLimitsByLimitId['codex'] ?? body.rateLimits
    let result = mergeRateLimits(
      null,
      { ...body, rateLimits: main, rateLimitsByLimitId: null },
      now,
      'full'
    )
    for (const [id, bucket] of Object.entries(body.rateLimitsByLimitId)) {
      if (bucket === null) continue
      if (id === (main.limitId ?? 'codex') || isDeepStrictEqual(bucket, main))
        continue
      result = mergeRateLimits(
        result,
        { rateLimits: { ...bucket, limitId: id } },
        now,
        'partial'
      )
    }
    return result
  }
  const snapshot = body.rateLimits
  if (!isCodexBucket(snapshot.limitId))
    return mergeOtherBucket(held, body, now, mode)
  const previous = held ?? emptyHeld()
  // A full read replaces. Merging it onto the windows already held would
  // keep a window the read did not send.
  const base =
    mode === 'full' ? [] : withoutUnlimited(previous.windows, snapshot)
  const incoming = bucketWindows(snapshot, base, now, mode)
  const suppliedCredits = snapshot.credits
  const kept = mode === 'partial' ? previous.credits : null
  const hasCreditValues =
    suppliedCredits != null &&
    (suppliedCredits.hasCredits != null ||
      suppliedCredits.unlimited != null ||
      suppliedCredits.balance != null)
  const next: HeldLimits = {
    plan: mergePlan(mode, snapshot.planType, previous.plan),
    credits: !hasCreditValues
      ? (kept ?? null)
      : {
          available: suppliedCredits?.hasCredits ?? kept?.available ?? null,
          unlimited: suppliedCredits?.unlimited ?? kept?.unlimited ?? null,
          balance: suppliedCredits?.balance ?? kept?.balance ?? null,
          fetchedAt: now
        },
    windows: mergeLimitWindows(base, incoming, now),
    reached: mergeReached(mode, snapshot, previous.reached, now),
    spendControl: mergeSpend(
      mode,
      snapshot.spendControlReached,
      previous.spendControl,
      now
    ),
    ordinaryUsage: mergeOrdinary(
      mode,
      body.ordinaryUsageAllowed,
      previous.ordinaryUsage,
      now
    )
  }
  if (
    held !== null &&
    mode === 'partial' &&
    incoming.length === 0 &&
    base === previous.windows &&
    next.plan === held.plan &&
    !hasCreditValues &&
    next.reached === held.reached &&
    next.spendControl === held.spendControl &&
    next.ordinaryUsage === held.ordinaryUsage
  ) {
    return held
  }
  return next
}

/** Keep the vendor stop as a status, without inventing a percentage or reset. */
const stopWindow = (stop: HeldStop): AccountLimits['windows'][number] => ({
  name: stop.status,
  label: null,
  model: null,
  usedPercent: null,
  resetsAt: null,
  windowMinutes: null,
  status: stop.status,
  fetchedAt: stop.fetchedAt
})

const quotaStatus = (held: HeldLimits): string | null =>
  held.reached?.status ??
  held.spendControl?.status ??
  held.ordinaryUsage?.status ??
  null

/** The shared limits body. Each window carries its own `fetchedAt`. */
export const accountLimitsFrom = (held: HeldLimits): AccountLimits => {
  const status = quotaStatus(held)
  return {
    plan: held.plan,
    raw: null,
    credits: held.credits ?? null,
    windows: [
      ...held.windows.map(window =>
        quotaNames.includes(window.name as QuotaName)
          ? { ...window, status }
          : window
      ),
      ...(held.reached === null ? [] : [stopWindow(held.reached)]),
      ...[held.spendControl, held.ordinaryUsage].flatMap(stop =>
        stop === null ? [] : [stopWindow(stop)]
      )
    ]
  }
}

/** Read the quota windows and stops Codex reports, preserving its full answer. */
export const limitsFromRead = (
  original: unknown,
  now: number
): AccountLimits => {
  const raw = jsonValueSchema.parse(original)
  const parsed = accountRateLimitsSchema.safeParse(original)
  const held = parsed.success
    ? mergeRateLimits(null, parsed.data, now, 'full')
    : null
  if (
    held === null ||
    (held.plan === null &&
      held.windows.length === 0 &&
      held.credits == null &&
      held.reached === null &&
      held.spendControl === null &&
      held.ordinaryUsage === null)
  ) {
    throw new HyperFailure(
      'provider-unavailable',
      'Codex sent plan limits Hyper cannot read.',
      {
        provider: 'codex',
        raw
      }
    )
  }
  return { ...accountLimitsFrom(held), raw }
}
