import { createId } from '../events/id.js'
import type { HarnessOptions } from '../events/json.js'
import type { NamedModel } from '../events/model-name.js'
import type { LogEntry } from '../events/schema.js'
import type { TurnId } from '../events/turn-id.js'
import type { JsonValue, SessionId, SessionSettings } from '../events/values.js'
import { HyperFailure, unsupportedByProvider } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import type { ConversationTarget, HistoryEntry } from '../host/session-store.js'
import type { SessionManager } from '../manager/types.js'
import {
  Catalogue,
  type CatalogueModel,
  type ResolvedSelection,
  type Settings,
  settingsSchema
} from '../providers/catalogue.js'
import type { ResumeHandle } from '../providers/contract.js'
import {
  type ActiveHost,
  type ActiveStart,
  activeParts,
  activeStartInSteps,
  readActive
} from './active.js'
import { formatHandoffInSteps, type HandoffLimits } from './format-handoff.js'
import {
  Handoff,
  type SwitchPlan,
  type SwitchResult,
  type SwitchSessionInput
} from './handoff.js'
import {
  conversationChange,
  createHistoryProjection,
  historyChange,
  projectHistory,
  projectHistoryInPages,
  readOneEpoch,
  type SnapshotRead
} from './history.js'
import { handoffParts, prepareTurns } from './prepared-turns.js'
import {
  finishReplacement,
  operationFingerprint,
  replacementFailure,
  unfinishedWork
} from './replacement.js'
import { TurnIndex } from './turn-index.js'
import { finishWorkInSlices, sliceWork } from './work.js'

type Host = ReturnType<typeof createKeeperHost>
type PlanHost = ActiveHost & Partial<Pick<Host, 'historyPagesTyped'>>
type PlanInput = Parameters<SessionManager['planSwitch']>[0] &
  Pick<Parameters<SessionManager['handoff']>[0], 'history'>
type Switched = Extract<LogEntry, { type: 'session.switched' }>
type SwitchHost = PlanHost &
  Pick<
    Host,
    | 'readHistory'
    | 'sessionSnapshot'
    | 'replaceConversation'
    | 'getConversationReplacement'
    | 'continueConversationReplacement'
    | 'appendHistory'
    | 'hasPendingPrompt'
    | 'hasPendingSteer'
    | 'hasPendingDeferredCommands'
  >

export type SwitchOptions = {
  catalogue: (provider: string) => Promise<Catalogue | undefined>
  nameModel: (provider: string, model: string) => NamedModel
  target: (input: {
    sessionId: string
    source: ConversationTarget
    provider: string
    harnessOptions?: HarnessOptions | undefined
    selection: ResolvedSelection
  }) => Promise<ConversationTarget>
  canDeliverHandoff: (provider: string) => boolean
}

const windowOf = (model: CatalogueModel, settings: Settings): number | null =>
  model.options
    .flatMap(option =>
      option.kind === 'select'
        ? [
            option.choices.find(choice => choice.id === settings[option.id])
              ?.contextWindow?.tokens
          ]
        : []
    )
    .find(value => value !== undefined) ??
  model.contextWindow?.tokens ??
  null

const currentModel = (settings: SessionSettings): string => {
  const { model } = settings
  return typeof model === 'string' && model.length > 0 ? model : 'unknown'
}

const isBefore = (turn: TurnId, other: TurnId): boolean =>
  Number(turn.slice(1)) < Number(other.slice(1))

type Previous = Switched['from'] & { resume: ResumeHandle }

/**
 * Follows the log, a page at a time, to the last binding the session left on
 * `provider`: null when that conversation can't be resumed.
 */
const followPrevious = (provider: string) => {
  let left: { from: Switched['from']; resume: ResumeHandle | undefined }[] = []
  // The handle on the newest row of that provider so far.
  let resume: ResumeHandle | undefined
  const onPage = (
    rows: readonly HistoryEntry<JsonValue>[],
    { entries, cursors }: ReturnType<typeof projectHistory>
  ) => {
    const newest = (before = Infinity) => {
      const row = rows.findLast(
        ({ cursor, definition }) =>
          cursor.entry < before && definition.providerId === provider
      )
      return row === undefined ? resume : row.resume
    }
    for (const event of entries) {
      // A binding that was replaced since is not there to go back to.
      if (
        event.type === 'session.restored' ||
        event.type === 'session.compacted' ||
        event.type === 'session.rebound'
      )
        left = left.filter(({ from }) => from.bindingId !== event.fromBindingId)
      else if (
        event.type === 'session.switched' &&
        event.from.provider === provider
      )
        left.push({
          from: event.from,
          resume: newest(cursors.get(event.id)?.entry)
        })
    }
    resume = newest()
  }
  const previous = (): Previous | undefined => {
    const last = left.at(-1)
    return last?.resume === undefined
      ? undefined
      : { ...last.from, resume: last.resume }
  }
  return { onPage, previous }
}

/** What moves a session to another binding. */
const bindingChanges = [
  'session.switched',
  'session.restored',
  'session.compacted',
  'session.rebound'
] as const

/**
 * What `followPrevious` finds, from the type index: only the rows that moved
 * the session, and the one before the switch that left `provider`. Undefined
 * when only the whole log can tell.
 */
const readPrevious = async (
  host: PlanHost,
  { view, check }: SnapshotRead,
  provider: string
): Promise<
  { changes: LogEntry[]; previous: Previous | undefined } | undefined
> => {
  const pages = await host.historyPagesTyped?.(
    view,
    bindingChanges,
    false,
    true
  )
  if (pages === undefined) return undefined
  const changes: LogEntry[] = []
  let left: { from: Switched['from']; row: number | undefined }[] = []
  const projection = createHistoryProjection()
  for (const page of pages) {
    check()
    const { entries, cursors } = projectHistory(
      view.sessionId,
      { ...view, entries: page },
      projection
    )
    for (const event of entries) {
      if (
        event.type === 'session.restored' ||
        event.type === 'session.compacted' ||
        event.type === 'session.rebound'
      )
        left = left.filter(({ from }) => from.bindingId !== event.fromBindingId)
      else if (event.type !== 'session.switched') continue
      else if (event.from.provider === provider)
        left.push({ from: event.from, row: cursors.get(event.id)?.entry })
      changes.push(event)
    }
  }
  const last = left.at(-1)
  if (last === undefined) return { changes, previous: undefined }
  if (last.row === undefined || last.row < 2) return undefined
  const [before] = host.historyPages(view, {
    raw: false,
    after: { entry: last.row - 2, eventIndex: null },
    rowsPerPage: 1
  })
  check()
  const row = before?.[0]
  if (
    row?.cursor.entry !== last.row - 1 ||
    row.definition.providerId !== provider
  )
    return undefined
  return {
    changes,
    previous:
      row.resume === undefined
        ? undefined
        : { ...last.from, resume: row.resume }
  }
}

/** The active conversation and the binding changes, without the whole log. */
const readBounded = (
  host: PlanHost,
  input: PlanInput,
  name: SwitchOptions['nameModel']
) =>
  readOneEpoch(host, input.sessionId as SessionId, async at => {
    const active = await readActive(host, at, { name })
    if (active === undefined) return undefined
    const { window, prepared, start } = active
    const { settings, tailBindingId, definition } = window
    if (settings === undefined || tailBindingId === undefined) return undefined
    const moved = await readPrevious(host, at, input.provider)
    if (moved === undefined) return undefined
    return {
      read: {
        source: at.view,
        entries: window.entries,
        unconfirmed: window.unconfirmed,
        initialBindingId: window.initialBindingId,
        bindingId: tailBindingId,
        definition,
        configured: { ...definition, settings }
      },
      ...moved,
      prepared,
      start,
      window
    }
  })

const readWhole = async (
  host: PlanHost,
  input: PlanInput,
  budget: ReturnType<typeof sliceWork>
) => {
  let left = followPrevious(input.provider)
  const read = await projectHistoryInPages(
    host,
    input.sessionId,
    undefined,
    undefined,
    () => {
      left = followPrevious(input.provider)
      return left.onPage
    }
  )
  const { entries, initialBindingId } = read
  const prepared = await prepareTurns(entries, initialBindingId, budget)
  const start =
    input.history === 'all'
      ? null
      : await finishWorkInSlices(activeStartInSteps(read, prepared), budget)
  return {
    read,
    changes: entries,
    previous: left.previous(),
    prepared,
    start,
    window: undefined
  }
}

const plan = async (
  host: PlanHost,
  input: PlanInput,
  options: Pick<SwitchOptions, 'catalogue' | 'nameModel'>,
  /** Whether the call needs entries only the whole log has. */
  whole = input.history === 'all'
) => {
  const budget = sliceWork()
  const bounded = whole
    ? undefined
    : await readBounded(host, input, options.nameModel)
  const { read, changes, previous, prepared, start, window } =
    bounded ?? (await readWhole(host, input, budget))
  const { entries, source } = read
  const offset = window?.offset ?? 0
  const catalogue = await options.catalogue(input.provider)
  const model = catalogue?.models.find(item => item.id === input.model)
  const targetWindow =
    model === undefined
      ? null
      : windowOf(
          model,
          Catalogue.resolve(catalogue, { model: model.id }).settings
        )
  /** Where a handoff in this mode begins: a turn, what was seen, or both. */
  const cutOf = (
    mode: SwitchPlan['mode']
  ): { start: ActiveStart | null; after?: string } => {
    const seen = mode === 'delta' ? previous?.seenThrough : undefined
    if (seen == null) return { start }
    // The first entry with that id: a log can repeat one.
    const position = entries.findIndex(entry => entry.id === seen)
    // It lies before the part that was read, so before the start as well.
    if (position < 0 && window !== undefined) return { start }
    return {
      start: start !== null && offset + position > start.at ? null : start,
      after: seen
    }
  }
  const factsOf = async (
    mode: SwitchPlan['mode'],
    targetWindow: number | null
  ): Promise<SwitchPlan> => {
    const { start, after } = cutOf(mode)
    const selected = await finishWorkInSlices(
      TurnIndex.selectInSteps(entries, prepared.index, after ?? null, offset),
      budget
    )
    let fromTurn: TurnId | null = start?.turn ?? null
    let toTurn: TurnId | null = fromTurn
    for (const { item } of selected) {
      const id =
        item.kind === 'compaction' ? item.collapsedTurnIds[0] : item.turnId
      if (start !== null && (id == null || isBefore(id, start.turn))) continue
      fromTurn ??= id ?? null
      toTurn = id ?? toTurn
      const pause = budget()
      if (pause !== undefined) await pause
    }
    return {
      mode,
      fromTurn,
      toTurn,
      throughEventId: Handoff.through(entries) ?? source.definition.incarnation,
      targetWindow
    }
  }
  return {
    read,
    changes,
    previous,
    prepared,
    window,
    budget,
    cutOf,
    factsOf,
    facts: await factsOf(
      previous === undefined ? 'full' : 'delta',
      targetWindow
    )
  }
}

export const planSwitch = async (
  host: PlanHost,
  input: PlanInput,
  options: Pick<SwitchOptions, 'catalogue' | 'nameModel'>
): Promise<SwitchPlan> => (await plan(host, input, options)).facts

const buildHandoff = async (
  { read, prepared, window, budget, cutOf }: Awaited<ReturnType<typeof plan>>,
  facts: SwitchPlan,
  nameModel: SwitchOptions['nameModel'],
  limits?: HandoffLimits | false,
  summary?: string | null
) => {
  const { definition } = read
  const { start, after } = cutOf(facts.mode)
  const found = await handoffParts(
    budget,
    read.entries,
    read.initialBindingId,
    definition,
    {
      sessionId: definition.sessionId,
      ...(after === undefined ? {} : { after })
    },
    nameModel,
    true,
    undefined,
    window,
    prepared
  )
  const parts = activeParts(found, start, after !== undefined)
  const result = await finishWorkInSlices(
    formatHandoffInSteps(parts, {
      ...(limits === undefined ? {} : { limits }),
      ...(summary === undefined
        ? {}
        : {
            summary:
              summary !== null &&
              facts.fromTurn !== null &&
              facts.toTurn !== null
                ? { text: summary, from: facts.fromTurn, to: facts.toTurn }
                : summary
          })
    }),
    budget
  )
  const selected = new Set(result.included)
  return {
    text: result.text,
    mode: facts.mode,
    turns: { first: facts.fromTurn, last: facts.toTurn },
    included: result.included,
    omitted: parts.flatMap(part =>
      part.kind === 'turn' && !selected.has(part.id) ? [part.id] : []
    ),
    estimatedTokens: Handoff.estimate(result.text)
  }
}

export const handoff = async (
  host: PlanHost,
  input: Parameters<SessionManager['handoff']>[0],
  options: Pick<SwitchOptions, 'catalogue' | 'nameModel'>,
  summary?: import('./summarize.js').SummarizeRangeResult
): ReturnType<SessionManager['handoff']> => {
  const planned = await plan(host, input, options)
  const { facts } = planned
  return {
    ...(await buildHandoff(
      planned,
      facts,
      options.nameModel,
      input.limits,
      summary?.text
    )),
    throughEventId: facts.throughEventId,
    ...(summary === undefined
      ? {}
      : summary.text === null
        ? { summary: null, reason: summary.reason, failure: summary.failure }
        : { summary: summary.text })
  }
}

export const switchSession = async (
  host: SwitchHost,
  input: SwitchSessionInput,
  options: SwitchOptions
): Promise<SwitchResult> => {
  const sessionId = input.sessionId as SessionId
  const operationId = input.commandId ?? createId()
  const fullId = `switch-fresh/${operationId}`
  const fingerprint = operationFingerprint(input)
  const refusal = (message: string) =>
    new HyperFailure('invalid-request', message, { sessionId })
  const stale = () =>
    new HyperFailure('invalid-request', Handoff.staleMessage, {
      refusal: 'stale-handoff',
      sessionId
    })

  const resultOf = (marker: Switched, pending: boolean): SwitchResult => ({
    bindingId: marker.to.bindingId,
    resumed: marker.to.resumed,
    mode: marker.mode,
    selection: Catalogue.storedSelection({
      model: marker.to.model,
      settings: marker.to.settings
    }),
    delivery: pending
      ? {
          state: 'pending',
          failure: 'The handoff will accompany the next prompt.'
        }
      : { state: 'delivered' }
  })
  const stableResult = (
    marker: Switched,
    id: string,
    pending: boolean
  ): SwitchResult => {
    const receipt = host
      .readHistory({ sessionId, raw: false })
      .entries.findLast(entry => {
        if (entry.type !== 'change') return false
        const { change } = entry
        return (
          change !== null &&
          typeof change === 'object' &&
          !Array.isArray(change) &&
          change['kind'] === 'switch-result' &&
          change['operationId'] === id
        )
      })
    if (receipt?.type === 'change') {
      const { change } = receipt
      if (
        change !== null &&
        typeof change === 'object' &&
        !Array.isArray(change)
      )
        return resultOf(marker, change['pending'] === true)
    }
    host.appendHistory({
      sessionId,
      operationId: `switch-result/${id}`,
      entries: [{ kind: 'switch-result', operationId: id, pending }]
    })
    return resultOf(marker, pending)
  }
  for (const id of [fullId, operationId]) {
    const saved = host.getConversationReplacement({
      sessionId,
      operationId: id
    })
    if (saved === undefined) continue
    const wrapped = historyChange(saved.input.historyChange)
    if (
      wrapped?.event.type !== 'session.switched' ||
      wrapped.fingerprint !== fingerprint
    )
      throw new HyperFailure(
        'invalid-request',
        'That command id was already used for a different request.',
        { sessionId, refusal: 'command-id-conflict' }
      )
    if (saved.refusal?.code === 'resume-target-missing' && id === operationId)
      break
    if (saved.refusal !== undefined)
      throw replacementFailure(saved.refusal, sessionId)
    if (saved.step === 'abandoned')
      throw refusal('The conversation replacement was abandoned.')
    if (saved.step === 'committed')
      return stableResult(
        wrapped.event,
        id,
        saved.result.firstPrompt === 'pending'
      )
    const resumed = await host.continueConversationReplacement({
      sessionId,
      operationId: id
    })
    if (
      'refused' in resumed &&
      resumed.refused.code === 'resume-target-missing' &&
      id === operationId
    )
      break
    finishReplacement(host, resumed, sessionId, id)
    return stableResult(
      wrapped.event,
      id,
      'firstPrompt' in resumed && resumed.firstPrompt === 'pending'
    )
  }

  const planned = await plan(
    host,
    { sessionId, provider: input.provider },
    options,
    // An older session's log is where its waiting handoff is found.
    host.sessionSnapshot({ sessionId, view: true }).pendingHandoff === undefined
  )
  const { previous, facts, changes } = planned
  const { entries, bindingId, source, definition, configured } = planned.read
  const provider = definition.providerId
  if (provider === input.provider)
    throw new HyperFailure('invalid-request', Handoff.sameProviderMessage, {
      refusal: 'already-on-provider',
      sessionId
    })
  if (!host.sessionSnapshot({ sessionId }).idle)
    throw refusal('A running turn, question, or approval prevents switching.')
  if (input.handoff.length === 0) throw refusal('The handoff is empty.')
  if (facts.throughEventId !== input.throughEventId) throw stale()
  // Waiting queued messages carry over to the new provider as they are.
  const unfinished = unfinishedWork(host, sessionId, 'switching')
  if (unfinished !== undefined) throw unfinished
  if (!options.canDeliverHandoff(input.provider))
    throw unsupportedByProvider(
      input.provider,
      'handoff',
      'The target provider cannot deliver a handoff.',
      sessionId
    )
  if (
    input.built !== undefined &&
    // The first turn is the builder's choice: active, or all of them.
    (input.built.mode !== facts.mode || input.built.turns.last !== facts.toTurn)
  )
    throw stale()

  const catalogue = await options.catalogue(input.provider)
  const model = catalogue?.models.find(item => item.id === input.model)
  const { settings: storedSettings } = definition.settings
  const oldSettings = settingsSchema.safeParse(storedSettings)
  const selection = Catalogue.resolve(catalogue, {
    model: input.model,
    settings: Catalogue.carryOver(catalogue, {
      model: input.model,
      stored: oldSettings.success ? oldSettings.data : {},
      given: input.settings ?? {},
      switching: provider !== input.provider
    })
  })
  const targetWindow =
    model === undefined ? null : windowOf(model, selection.settings)
  const target = await options.target({
    sessionId,
    source: configured,
    provider: input.provider,
    harnessOptions: input.harnessOptions,
    selection
  })
  const oldModel = currentModel(definition.settings)
  const outgoing = changes.findLast(
    entry =>
      entry.type === 'session.switched' && entry.to.bindingId === bindingId
  )
  const carrying = host.sessionSnapshot({
    sessionId,
    view: true
  }).pendingHandoff
  const pendingHandoff =
    carrying !== undefined
      ? carrying !== null
      : outgoing?.type === 'session.switched' &&
        !entries.some(
          entry =>
            entry.type === 'session.handoff' &&
            entry.switchEntryId === outgoing.id
        )
  const seen = pendingHandoff
    ? changes.findLast(
        entry =>
          entry.type === 'session.switched' &&
          entry.from.bindingId === bindingId
      )
    : undefined
  const seenThrough = pendingHandoff
    ? seen?.type === 'session.switched'
      ? seen.from.seenThrough
      : null
    : (Handoff.through(entries) ?? null)
  const move = async (fallback: boolean): Promise<SwitchResult> => {
    const resume = fallback ? undefined : previous
    const id = fallback ? fullId : operationId
    const rebuilt =
      fallback && input.fullHandoff === undefined
        ? await buildHandoff(
            planned,
            await planned.factsOf('full', targetWindow),
            options.nameModel
          )
        : undefined
    const selected = fallback ? rebuilt : input.built
    const text =
      fallback && input.fullHandoff !== undefined
        ? input.fullHandoff
        : (rebuilt?.text ?? input.handoff)
    const selectedFacts = fallback
      ? await planned.factsOf('full', targetWindow)
      : facts
    const marker: Switched = {
      type: 'session.switched',
      formatVersion: 1,
      id: createId(),
      sessionId,
      at: Date.now(),
      from: {
        bindingId: bindingId,
        provider,
        model: oldModel,
        modelName: options.nameModel(provider, oldModel),
        seenThrough
      },
      to: {
        bindingId: resume?.bindingId ?? createId(),
        provider: input.provider,
        model: selection.model,
        modelName: options.nameModel(input.provider, selection.model),
        settings: selection.settings,
        resumed: resume !== undefined
      },
      mode: selectedFacts.mode,
      turns: selected?.turns ?? {
        first: selectedFacts.fromTurn,
        last: selectedFacts.toTurn
      },
      ...(selected === undefined
        ? {}
        : { included: selected.included, omitted: selected.omitted }),
      attachments: [],
      forkSummary: 'unsupported',
      handoff: text,
      estimatedTokens: Handoff.estimate(text)
    }
    const result = await host.replaceConversation({
      sessionId,
      operationId: id,
      expected: {
        incarnation: source.definition.incarnation,
        historyRevision: source.historyRevision,
        epoch: source.epoch
      },
      target,
      mode:
        resume === undefined
          ? { kind: 'fresh' }
          : { kind: 'resume', resume: resume.resume },
      historyChange: conversationChange(id, fingerprint, marker),
      firstPrompt: { text }
    })
    if (
      !fallback &&
      resume !== undefined &&
      'refused' in result &&
      result.refused.code === 'resume-target-missing'
    ) {
      return move(true)
    }
    finishReplacement(host, result, sessionId, id)
    return stableResult(
      marker,
      id,
      'firstPrompt' in result && result.firstPrompt === 'pending'
    )
  }
  return move(
    host.getConversationReplacement({ sessionId, operationId })?.refusal
      ?.code === 'resume-target-missing'
  )
}
