import { alphabetical } from 'radash'
import { z } from 'zod'
import { type IndexedTurn, TurnIndex } from '../conversation/turn-index.js'
import type { NamedModel } from '../events/model-name.js'
import {
  instantSchema,
  type LogEntry,
  type SharedEntry,
  type SummaryUsage,
  type UsageModelShare,
  type UsageTokens
} from '../events/schema.js'
import { type FailureKind, HyperFailure, unreachable } from '../failure.js'
import type { SessionManager } from '../manager/types.js'
import { resolveModelName } from '../providers/catalogue.js'
import type { ProviderEntry } from '../providers/registry.js'

type UsageEntry = Extract<LogEntry, { type: 'usage' }>
type CompletedEntry = Extract<LogEntry, { type: 'turn.completed' }>

/**
 * One token field summed across turns and `byModel` shares. `sum` is
 * null when nothing summed into the group reported it. `missing` counts
 * the contributions to the group that did not report it: each turn
 * counted in the group, and each `byModel` share added to the group.
 * A partial sum is visible in `--json`. In the grand totals only turns
 * contribute.
 */
export type UsageFieldSum = {
  sum: number | null
  missing: number
}

export type UsageTokenSums = { [K in keyof UsageTokens]-?: UsageFieldSum }

/**
 * Cost summed by who produced the number. `unknown` counts the
 * contributions whose cost is null: each completed turn counted here
 * with no usage frame or a null cost, and each `byModel` share added
 * here with a null cost. None of them is treated as free.
 */
export type UsageCostSums = {
  vendor: number | null
  estimate: number | null
  unknown: number
}

/** Usage totals for one provider and model. */
export type UsageSummaryGroup = {
  provider: string
  /**
   * The model that answered, or the session model when the turn has no
   * usage. Null when a usage frame names no model.
   */
  model: string | null
  /** `model`'s name, from the provider's own mapping; null with `model`. */
  name: NamedModel | null
  /**
   * Turns with a `turn.completed` in the window, each counted once under
   * its main model. A model seen only in other turns' `byModel` has
   * `turns: 0`. The `turnsWith…` counts belong to the group where the
   * turn is counted. A share's gaps are in `tokens` `missing` and
   * `costUsd.unknown` of the share's group.
   */
  turns: number
  turnsWithoutUsage: number
  /**
   * Turns that have a usage frame and a null cost. A turn with no usage
   * frame is `turnsWithoutUsage`, not this. `costUsd.unknown` counts both.
   */
  turnsWithoutCost: number
  /**
   * Turns that have a usage frame but no token total: `total` is null
   * and `input` or `output` is null, so the turn is not in `tokens.total`.
   */
  turnsWithIncompleteTokens: number
  /**
   * Vendor token counts. Hyper never estimates a token count. Sums
   * include `byModel` shares of turns counted under another model.
   */
  tokens: UsageTokenSums
  /** Sums include `byModel` shares, as `tokens` does. */
  costUsd: UsageCostSums
}

export type UsageSummaryTotals = Omit<
  UsageSummaryGroup,
  'provider' | 'model' | 'name'
>

/**
 * Sessions Hyper ran, over `[since, now]`. The vendors' own history
 * files are not read.
 */
export type UsageSummary = {
  /** Some saved entries or sessions could not be read. */
  incomplete: boolean
  since: number
  now: number
  groups: readonly UsageSummaryGroup[]
  totals: UsageSummaryTotals
  /** Sessions whose history could not be read. Their usage is excluded. */
  sessionsUnreadable: number
  /** The session ids and reasons for the omitted histories. */
  unreadableSessions: readonly UnreadableSession[]
}

const summaryInputSchema = z
  .object({
    since: instantSchema,
    now: instantSchema
  })
  .refine(input => input.since <= input.now)

const emptyField = (): UsageFieldSum => ({ sum: null, missing: 0 })

const emptyTokens = (): UsageTokenSums => ({
  input: emptyField(),
  cachedRead: emptyField(),
  cacheCreation: emptyField(),
  cacheCreationExtended: emptyField(),
  output: emptyField(),
  reasoning: emptyField(),
  total: emptyField()
})

const missField = (field: UsageFieldSum): UsageFieldSum => ({
  sum: field.sum,
  missing: field.missing + 1
})

const missTokens = (tokens: UsageTokenSums): UsageTokenSums => ({
  input: missField(tokens.input),
  cachedRead: missField(tokens.cachedRead),
  cacheCreation: missField(tokens.cacheCreation),
  cacheCreationExtended: missField(tokens.cacheCreationExtended),
  output: missField(tokens.output),
  reasoning: missField(tokens.reasoning),
  total: missField(tokens.total)
})

const addCount = (
  current: number | null,
  next: number | null
): number | null => {
  if (next === null) return current
  if (current === null) return next
  return current + next
}

/** A summed field plus one value. A null value adds nothing. */
const addAmount = (
  field: UsageFieldSum,
  next: number | null
): UsageFieldSum => ({
  sum: addCount(field.sum, next),
  missing: field.missing
})

/**
 * A contribution's field (a turn or a share): counted in `missing` when
 * the contribution did not report it.
 */
const countMissing = (
  field: UsageFieldSum,
  next: number | null
): UsageFieldSum => (next === null ? missField(field) : field)

/**
 * A group's running numbers, before the group is named. The grand
 * totals fold into one too.
 */
type Tally = Omit<UsageSummaryTotals, 'costUsd'> & {
  vendorCost: number | null
  estimateCost: number | null
  unknown: number
}

const freshTally = (): Tally => ({
  turns: 0,
  turnsWithoutUsage: 0,
  turnsWithoutCost: 0,
  turnsWithIncompleteTokens: 0,
  tokens: emptyTokens(),
  vendorCost: null,
  estimateCost: null,
  unknown: 0
})

/**
 * The total this turn contributes. The vendor's `total` wins. When that
 * is null and both `input` and `output` are present, the contribution is
 * `input + output`. Input already includes cache, so cache is not added
 * again. Otherwise the turn has no total.
 */
const countedTotal = (tokens: UsageTokens): number | null => {
  if (tokens.total !== null) return tokens.total
  if (tokens.input !== null && tokens.output !== null) {
    return tokens.input + tokens.output
  }
  return null
}

type TokenValues = { [K in keyof UsageTokenSums]: number | null }

const countedValues = (tokens: UsageTokens): TokenValues => ({
  input: tokens.input,
  cachedRead: tokens.cachedRead,
  cacheCreation: tokens.cacheCreation,
  cacheCreationExtended: tokens.cacheCreationExtended ?? null,
  output: tokens.output,
  reasoning: tokens.reasoning,
  total: countedTotal(tokens)
})

const eachField = (
  sums: UsageTokenSums,
  values: TokenValues,
  step: (field: UsageFieldSum, next: number | null) => UsageFieldSum
): UsageTokenSums => ({
  input: step(sums.input, values.input),
  cachedRead: step(sums.cachedRead, values.cachedRead),
  cacheCreation: step(sums.cacheCreation, values.cacheCreation),
  cacheCreationExtended: step(
    sums.cacheCreationExtended,
    values.cacheCreationExtended
  ),
  output: step(sums.output, values.output),
  reasoning: step(sums.reasoning, values.reasoning),
  total: step(sums.total, values.total)
})

/**
 * Tokens and cost added to the sums, from a whole turn or one `byModel`
 * share. Counts no turn and no gap; `recordTurn` and `addShare` count
 * the gaps.
 */
const addAmounts = (
  tally: Tally,
  amounts: Pick<UsageModelShare, 'tokens' | 'cost'>
): Tally => {
  const tokens = eachField(
    tally.tokens,
    countedValues(amounts.tokens),
    addAmount
  )
  const { cost } = amounts
  if (cost === null) return { ...tally, tokens }
  switch (cost.source) {
    case 'vendor':
      return {
        ...tally,
        tokens,
        vendorCost: addCount(tally.vendorCost, cost.usd)
      }
    case 'estimate':
      return {
        ...tally,
        tokens,
        estimateCost: addCount(tally.estimateCost, cost.usd)
      }
    default:
      return unreachable(cost.source)
  }
}

/**
 * One turn with a usage frame, counted: the turn, the token fields it
 * did not report, a missing countable total, and a null cost. Adds no
 * amounts.
 */
const recordTurn = (tally: Tally, usage: UsageEntry): Tally => {
  const values = countedValues(usage.tokens)
  const costless = usage.cost === null
  return {
    ...tally,
    turns: tally.turns + 1,
    tokens: eachField(tally.tokens, values, countMissing),
    turnsWithIncompleteTokens:
      values.total === null
        ? tally.turnsWithIncompleteTokens + 1
        : tally.turnsWithIncompleteTokens,
    turnsWithoutCost: costless
      ? tally.turnsWithoutCost + 1
      : tally.turnsWithoutCost,
    unknown: costless ? tally.unknown + 1 : tally.unknown
  }
}

/**
 * One `byModel` share added to its model's group: its tokens and cost,
 * with each token field it did not report counted in `missing` and a
 * null cost counted in `unknown`. Counts no turn and no `turnsWith…`.
 */
const addShare = (tally: Tally, share: UsageModelShare): Tally => {
  const counted: Tally = {
    ...tally,
    tokens: eachField(tally.tokens, countedValues(share.tokens), countMissing),
    unknown: share.cost === null ? tally.unknown + 1 : tally.unknown
  }
  return addAmounts(counted, share)
}

const withoutUsage = (tally: Tally): Tally => ({
  ...tally,
  turns: tally.turns + 1,
  turnsWithoutUsage: tally.turnsWithoutUsage + 1,
  unknown: tally.unknown + 1,
  tokens: missTokens(tally.tokens)
})

/**
 * What one whole turn contributes: counted, with its own tokens and
 * cost. Totals always fold this way. A group folds this way when the
 * turn has no `byModel`.
 */
const foldWholeTurn = (tally: Tally, usage: UsageEntry | null): Tally =>
  usage === null
    ? withoutUsage(tally)
    : addAmounts(recordTurn(tally, usage), usage)

/**
 * One binding's part of a session: the turns that ran while it was the
 * active binding, credited to its provider and model.
 */
export type SessionFacts = {
  provider: string
  sessionModel: string
  /** Last usage at or before `now` for each turn. A later event replaces. */
  usageByTurn: ReadonlyMap<string, UsageEntry>
  /** Completed in the window. Null when the completion named no turn. */
  completedTurnIds: readonly (string | null)[]
}

export type UnreadableSession = {
  sessionId: string
  kind: FailureKind
}

type BindingTurns = {
  usageByTurn: Map<string, UsageEntry>
  seen: Set<string>
  completedTurnIds: (string | null)[]
}

type Session = Pick<
  Awaited<ReturnType<SessionManager['listSessions']>>[number],
  'sessionId' | 'provider' | 'model'
>
type HistoryManager = {
  listSessions(): Promise<readonly Session[]>
  read: SessionManager['read']
}
type SessionRead =
  | {
      status: 'read'
      facts: SessionFacts[]
      summaries: Map<string, SummaryUsage>
      incomplete: boolean
    }
  | ({ status: 'unreadable' } & UnreadableSession)

const readFacts = async (
  manager: HistoryManager,
  session: Session,
  since: number,
  now: number
): Promise<SessionRead> => {
  const { sessionId } = session
  if (session.provider === undefined || session.model === undefined)
    return { status: 'unreadable', sessionId, kind: 'other' }
  const index = TurnIndex.builder(sessionId)
  const entries: SharedEntry[] = []

  try {
    await manager.read({ sessionId }, entry => {
      if (entry.at > now) return
      entries.push(entry)
      index.push(entry)
    })
  } catch (error) {
    return {
      status: 'unreadable',
      sessionId,
      kind: error instanceof HyperFailure ? error.kind : 'other'
    }
  }

  const indexed = index.finish().turns[Symbol.iterator]()
  const tagged = new Map<string, IndexedTurn>()
  const selections = new Map<string, { provider: string; model: string }>()
  const byBinding = new Map<string, BindingTurns>()
  let latest: IndexedTurn | undefined
  let bindingId = sessionId
  let selection = { provider: session.provider, model: session.model }
  selections.set(bindingId, selection)

  const turnsOf = (entry: UsageEntry | CompletedEntry): BindingTurns => {
    const owner =
      latest?.completed === entry.id
        ? latest
        : ((entry.turnId === undefined
            ? undefined
            : tagged.get(entry.turnId)) ?? latest)
    const id = owner?.bindingId ?? bindingId
    const known = byBinding.get(id)
    if (known !== undefined) return known
    const fresh: BindingTurns = {
      usageByTurn: new Map(),
      seen: new Set(),
      completedTurnIds: []
    }
    byBinding.set(id, fresh)
    return fresh
  }

  for (const entry of entries) {
    if (entry.type === 'turn.started') latest = indexed.next().value
    // Learn an id at the same point in the history as the index. This
    // keeps a later turn with a reused id from taking an earlier event.
    if (
      latest !== undefined &&
      entry.turnId === latest.vendorTurnId &&
      latest.vendorTurnId !== null
    )
      tagged.set(latest.vendorTurnId, latest)
    switch (entry.type) {
      case 'session.started':
        selection = { provider: entry.provider, model: entry.model }
        break
      case 'session.forked':
        bindingId = entry.sessionId
        break
      case 'session.switched':
        bindingId = entry.to.bindingId
        selection = { provider: entry.to.provider, model: entry.to.model }
        break
      case 'session.compacted':
      case 'session.restored':
      case 'session.rebound':
        bindingId = entry.toBindingId
        break
      case 'session.selection':
        selection = { ...selection, model: entry.model }
        break
    }
    selections.set(bindingId, selection)
    if (entry.type === 'usage') {
      turnsOf(entry).usageByTurn.set(entry.turnId, entry)
      continue
    }
    if (entry.type !== 'turn.completed' || entry.at < since) continue
    const turns = turnsOf(entry)
    if (entry.turnId === undefined) {
      turns.completedTurnIds.push(null)
      continue
    }
    if (turns.seen.has(entry.turnId)) continue
    turns.seen.add(entry.turnId)
    turns.completedTurnIds.push(entry.turnId)
  }

  const summaries = new Map<string, SummaryUsage>()
  for (const entry of entries)
    if (
      entry.type === 'session.compacted' &&
      entry.at >= since &&
      entry.summaryUsage !== undefined
    )
      summaries.set(entry.compactionId, entry.summaryUsage)
  const facts: SessionFacts[] = []
  for (const [id, selected] of selections) {
    const turns = byBinding.get(id)
    if (turns === undefined) continue
    facts.push({
      provider: selected.provider,
      sessionModel: selected.model,
      usageByTurn: turns.usageByTurn,
      completedTurnIds: turns.completedTurnIds
    })
  }
  return {
    status: 'read',
    facts,
    summaries,
    incomplete: entries.some(
      entry => entry.type === 'raw' && entry.issue !== undefined
    )
  }
}

const toTotals = (tally: Tally): UsageSummaryTotals => ({
  turns: tally.turns,
  turnsWithoutUsage: tally.turnsWithoutUsage,
  turnsWithoutCost: tally.turnsWithoutCost,
  turnsWithIncompleteTokens: tally.turnsWithIncompleteTokens,
  tokens: tally.tokens,
  costUsd: {
    vendor: tally.vendorCost,
    estimate: tally.estimateCost,
    unknown: tally.unknown
  }
})

const toGroup = (
  provider: string,
  model: string | null,
  tally: Tally,
  recordedName: NamedModel | undefined,
  parseModelId: ProviderEntry['parseModelId']
): UsageSummaryGroup => ({
  provider,
  model,
  name:
    model === null
      ? null
      : (recordedName ?? resolveModelName(model, parseModelId)),
  ...toTotals(tally)
})

/**
 * Sum Hyper's own session logs by provider and model.
 *
 * A turn counts when its `turn.completed` falls in `[since, now]`, under
 * the provider of the binding that was active when it ran. Its
 * usage is the last `usage` for that turn with `at <= now`, in log
 * order; a repeated event replaces the earlier one and is not added.
 * A non-empty `byModel` splits that turn's tokens and cost across the
 * entries' models. The turn still counts once, under `model`, and its
 * per-turn counts (`turnsWithoutCost`, `turnsWithIncompleteTokens`) and
 * its own gaps (`missing`, `unknown`) land there with it. A share adds
 * its amounts to its model's group, and each token field or cost it did
 * not report to that group's `missing` or `unknown`. Totals stay the
 * turn's own numbers, so a share cannot change them.
 * Without `byModel`, the whole turn lands on one model.
 * Events after `now` are ignored. A completion with no usage counts as
 * unknown, not zero. A frame with no countable total increments
 * `turnsWithIncompleteTokens`. When `total` is null and both `input`
 * and `output` are present, the summed total is `input + output`.
 * Sessions whose history cannot be read are counted in
 * `sessionsUnreadable`. The vendors' own history files are not read.
 * A completed `session.compacted` can contribute its summarizer's tokens
 * and recorded vendor cost without adding a turn or affecting context.
 * An interrupted or failed summary leaves no such entry for this view.
 */
export const summarizeUsage = async (input: {
  manager: HistoryManager
  since: number
  now: number
  providers: readonly Pick<ProviderEntry, 'id' | 'parseModelId'>[]
}): Promise<UsageSummary> => {
  const parsed = summaryInputSchema.safeParse({
    since: input.since,
    now: input.now
  })
  if (!parsed.success) {
    throw new HyperFailure(
      'invalid-request',
      'The usage summary window is not valid.'
    )
  }
  const { since, now } = parsed.data
  const sessions = await input.manager
    .listSessions()
    .catch((error: unknown) => {
      if (!(error instanceof HyperFailure) || error.sessionId === undefined) {
        throw error
      }
      throw new HyperFailure(
        error.kind,
        `Could not list session ${error.sessionId}: ${error.message}`,
        { ...error, cause: error }
      )
    })
  const reads = await Promise.all(
    sessions.map(session => readFacts(input.manager, session, since, now))
  )
  const unreadableSessions = reads.flatMap(read =>
    read.status === 'unreadable'
      ? [{ sessionId: read.sessionId, kind: read.kind }]
      : []
  )
  const facts = reads.flatMap(read =>
    read.status === 'read' ? read.facts : []
  )
  const summaries = new Map<string, SummaryUsage>()
  for (const read of reads)
    if (read.status === 'read')
      for (const [id, usage] of read.summaries) summaries.set(id, usage)
  const aggregated = aggregateUsage(facts, input.providers, summaries.values())
  return {
    since,
    now,
    groups: aggregated.groups,
    totals: aggregated.totals,
    incomplete: reads.some(
      read => read.status === 'unreadable' || read.incomplete
    ),
    sessionsUnreadable: unreadableSessions.length,
    unreadableSessions
  }
}

const usageFor = (
  facts: SessionFacts,
  turnId: string | null
): UsageEntry | null => {
  if (turnId === null) return null
  return facts.usageByTurn.get(turnId) ?? null
}

const foldSession = (tally: Tally, facts: SessionFacts): Tally =>
  facts.completedTurnIds.reduce(
    (current, turnId) => foldWholeTurn(current, usageFor(facts, turnId)),
    tally
  )

type Tallies = Map<string, Map<string | null, Tally>>
type RecordedNames = Map<string, Map<string, NamedModel>>

const recordName = (
  names: RecordedNames,
  provider: string,
  model: string | null,
  name: NamedModel | null | undefined
): void => {
  if (model === null || name === undefined || name === null) return
  const byModel = names.get(provider) ?? new Map<string, NamedModel>()
  if (!byModel.has(model)) byModel.set(model, name)
  names.set(provider, byModel)
}

const attributeSession = (
  tallies: Tallies,
  names: RecordedNames,
  facts: SessionFacts
): void => {
  const update = (
    model: string | null,
    change: (tally: Tally) => Tally
  ): void => {
    const byModel =
      tallies.get(facts.provider) ?? new Map<string | null, Tally>()
    byModel.set(model, change(byModel.get(model) ?? freshTally()))
    tallies.set(facts.provider, byModel)
  }
  for (const turnId of facts.completedTurnIds) {
    const usage = usageFor(facts, turnId)
    if (usage === null || usage.byModel === undefined) {
      const model = usage === null ? facts.sessionModel : usage.model
      if (usage !== null)
        recordName(names, facts.provider, model, usage.modelName)
      update(model, tally => foldWholeTurn(tally, usage))
      continue
    }
    recordName(names, facts.provider, usage.model, usage.modelName)
    // The turn and its per-turn counts land once, under the main
    // answering model. Each share adds that model's tokens and cost, and
    // its own gaps to `missing` and `unknown`.
    update(usage.model, tally => recordTurn(tally, usage))
    for (const share of usage.byModel) {
      recordName(names, facts.provider, share.model, share.name)
      update(share.model, tally => addShare(tally, share))
    }
  }
}

const attributeSummary = (
  tallies: Tallies,
  names: RecordedNames,
  summary: SummaryUsage
): void => {
  const { provider } = summary
  const byModel = tallies.get(provider) ?? new Map<string | null, Tally>()
  for (const usage of summary.records) {
    if (usage.byModel === undefined) {
      recordName(names, provider, usage.model, usage.modelName)
      byModel.set(
        usage.model,
        addAmounts(byModel.get(usage.model) ?? freshTally(), usage)
      )
    } else {
      for (const share of usage.byModel) {
        recordName(names, provider, share.model, share.name)
        byModel.set(
          share.model,
          addAmounts(byModel.get(share.model) ?? freshTally(), share)
        )
      }
    }
  }
  tallies.set(provider, byModel)
}

// A provider with tallies but no entry in `providers` gets unread model
// names, which look the same as ids its parser could not read. Say so
// once per summary per provider, in one stderr line.
const reportMissingProviders = (
  tallies: Tallies,
  providerIds: ReadonlySet<string>
): void => {
  for (const provider of tallies.keys()) {
    if (providerIds.has(provider)) continue
    const line = `hyper: usage summary has no entry for provider ${JSON.stringify(provider)}; its models are named unread`
    process.stderr.write(`${line}\n`)
  }
}

/**
 * Group completed turns by provider and model. `byModel` shares split
 * tokens and cost. Grand totals are the turns themselves.
 */
export const aggregateUsage = (
  sessions: readonly SessionFacts[],
  providers: readonly Pick<ProviderEntry, 'id' | 'parseModelId'>[],
  summaries: Iterable<SummaryUsage> = []
): Pick<UsageSummary, 'groups' | 'totals'> => {
  const parsers = new Map(
    providers.map(provider => [provider.id, provider.parseModelId])
  )
  const tallies: Tallies = new Map()
  const names: RecordedNames = new Map()
  for (const facts of sessions) attributeSession(tallies, names, facts)
  let total = sessions.reduce(foldSession, freshTally())
  for (const summary of summaries) {
    attributeSummary(tallies, names, summary)
    for (const usage of summary.records) total = addAmounts(total, usage)
  }
  reportMissingProviders(
    tallies,
    new Set(providers.map(provider => provider.id))
  )
  const groups = alphabetical(
    [...tallies.entries()],
    ([provider]) => provider
  ).flatMap(([provider, byModel]) =>
    alphabetical([...byModel.entries()], ([model]) => model ?? '').map(
      ([model, tally]) =>
        toGroup(
          provider,
          model,
          tally,
          model === null ? undefined : names.get(provider)?.get(model),
          parsers.get(provider)
        )
    )
  )
  return { groups, totals: toTotals(total) }
}
