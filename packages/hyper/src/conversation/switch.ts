import { createId } from '../events/id.js'
import type { HarnessOptions } from '../events/json.js'
import type { NamedModel } from '../events/model-name.js'
import type { LogEntry } from '../events/schema.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure, unsupportedByProvider } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import type { ConversationTarget } from '../host/session-store.js'
import type { SessionManager } from '../manager/types.js'
import {
  Catalogue,
  type CatalogueModel,
  type ResolvedSelection,
  type Settings,
  settingsSchema
} from '../providers/catalogue.js'
import { formatHandoff } from './format-handoff.js'
import {
  Handoff,
  type SwitchPlan,
  type SwitchResult,
  type SwitchSessionInput
} from './handoff.js'
import { conversationChange, historyChange, projectHistory } from './history.js'
import {
  finishReplacement,
  operationFingerprint,
  replacementFailure,
  unfinishedWork
} from './replacement.js'
import { TurnIndex } from './turn-index.js'
import { turnsFromEntries } from './turns.js'

type Host = ReturnType<typeof createKeeperHost>
type History = ReturnType<Host['readHistory']>
type Switched = Extract<LogEntry, { type: 'session.switched' }>
type SwitchHost = Pick<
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

const currentModel = (history: History): string => {
  const { model } = history.definition.settings
  return typeof model === 'string' && model.length > 0 ? model : 'unknown'
}

const previousBinding = (
  history: History,
  view: ReturnType<typeof projectHistory>,
  provider: string
) => {
  const superseded = new Set<string>()
  for (let index = view.entries.length - 1; index >= 0; index--) {
    const event = view.entries[index]
    if (
      event?.type === 'session.restored' ||
      event?.type === 'session.compacted' ||
      event?.type === 'session.rebound'
    )
      superseded.add(event.fromBindingId)
    if (
      event?.type !== 'session.switched' ||
      event.from.provider !== provider ||
      superseded.has(event.from.bindingId)
    )
      continue
    const cursor = view.cursors.get(event.id)
    const source = history.entries.findLast(
      entry =>
        cursor !== undefined &&
        entry.cursor.entry < cursor.entry &&
        entry.definition.providerId === provider
    )
    if (source?.resume !== undefined)
      return { ...event.from, resume: source.resume }
    return undefined
  }
  return undefined
}

const factsOf = (
  history: History,
  view: ReturnType<typeof projectHistory>,
  seenThrough: string | null,
  mode: SwitchPlan['mode'],
  targetWindow: number | null
): SwitchPlan => {
  const selected = TurnIndex.select(
    view.entries,
    TurnIndex.build(view.entries, view.initialBindingId),
    mode === 'delta' ? seenThrough : null
  )
  const ids = selected.flatMap(({ item }) =>
    item.kind === 'compaction'
      ? item.collapsedTurnIds.slice(0, 1)
      : item.turnId === null
        ? []
        : [item.turnId]
  )
  return {
    mode,
    fromTurn: ids[0] ?? null,
    toTurn: ids.at(-1) ?? null,
    throughEventId:
      Handoff.through(view.entries) ?? history.definition.incarnation,
    targetWindow
  }
}

const plan = async (
  host: Pick<Host, 'readHistory'>,
  input: Parameters<SessionManager['planSwitch']>[0],
  options: Pick<SwitchOptions, 'catalogue'>
) => {
  const history = host.readHistory({
    sessionId: input.sessionId as SessionId,
    raw: false
  })
  const view = projectHistory(input.sessionId, history)
  const previous = previousBinding(history, view, input.provider)
  const catalogue = await options.catalogue(input.provider)
  const model = catalogue?.models.find(item => item.id === input.model)
  const targetWindow =
    model === undefined
      ? null
      : windowOf(
          model,
          Catalogue.resolve(catalogue, { model: model.id }).settings
        )
  return {
    history,
    view,
    previous,
    facts: factsOf(
      history,
      view,
      previous?.seenThrough ?? null,
      previous === undefined ? 'full' : 'delta',
      targetWindow
    )
  }
}

export const planSwitch = async (
  host: Pick<Host, 'readHistory'>,
  input: Parameters<SessionManager['planSwitch']>[0],
  options: Pick<SwitchOptions, 'catalogue'>
): Promise<SwitchPlan> => (await plan(host, input, options)).facts

const buildHandoff = (
  history: History,
  view: ReturnType<typeof projectHistory>,
  facts: SwitchPlan,
  seenThrough: string | null,
  nameModel: SwitchOptions['nameModel'],
  summary?: string | null
) => {
  const parts = [
    ...turnsFromEntries(
      view.entries,
      view.initialBindingId,
      history.definition,
      {
        sessionId: history.definition.sessionId,

        ...(facts.mode === 'delta' && seenThrough !== null
          ? { after: seenThrough }
          : {})
      },
      nameModel,
      true
    )
  ]
  const result = formatHandoff(
    parts,
    summary === undefined
      ? {}
      : {
          summary:
            summary !== null && facts.fromTurn !== null && facts.toTurn !== null
              ? { text: summary, from: facts.fromTurn, to: facts.toTurn }
              : summary
        }
  )
  const all = parts.flatMap(part => (part.kind === 'turn' ? [part.id] : []))
  const selected = new Set(result.included)
  return {
    text: result.text,
    mode: facts.mode,
    turns: { first: facts.fromTurn, last: facts.toTurn },
    included: result.included,
    omitted: all.filter(id => !selected.has(id)),
    estimatedTokens: Handoff.estimate(result.text)
  }
}

export const handoff = async (
  host: Pick<Host, 'readHistory'>,
  input: Parameters<SessionManager['handoff']>[0],
  options: Pick<SwitchOptions, 'catalogue' | 'nameModel'>,
  summary?: import('./summarize.js').SummarizeRangeResult
): ReturnType<SessionManager['handoff']> => {
  const { history, view, previous, facts } = await plan(host, input, options)
  return {
    ...buildHandoff(
      history,
      view,
      facts,
      previous?.seenThrough ?? null,
      options.nameModel,
      summary?.text
    ),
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

  const { history, view, previous, facts } = await plan(
    host,
    { sessionId, provider: input.provider },
    options
  )
  const provider = history.definition.providerId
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
    (input.built.mode !== facts.mode ||
      input.built.turns.first !== facts.fromTurn ||
      input.built.turns.last !== facts.toTurn)
  )
    throw stale()

  const catalogue = await options.catalogue(input.provider)
  const model = catalogue?.models.find(item => item.id === input.model)
  const { settings: storedSettings } = history.definition.settings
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
    source: view.definition,
    provider: input.provider,
    harnessOptions: input.harnessOptions,
    selection
  })
  const oldModel = currentModel(history)
  const outgoing = view.entries.findLast(
    entry =>
      entry.type === 'session.switched' && entry.to.bindingId === view.bindingId
  )
  const carrying = host.sessionSnapshot({
    sessionId,
    view: true
  }).pendingHandoff
  const pendingHandoff =
    carrying !== undefined
      ? carrying !== null
      : outgoing?.type === 'session.switched' &&
        !view.entries.some(
          entry =>
            entry.type === 'session.handoff' &&
            entry.switchEntryId === outgoing.id
        )
  const seen = pendingHandoff
    ? view.entries.findLast(
        entry =>
          entry.type === 'session.switched' &&
          entry.from.bindingId === view.bindingId
      )
    : undefined
  const seenThrough = pendingHandoff
    ? seen?.type === 'session.switched'
      ? seen.from.seenThrough
      : null
    : (Handoff.through(view.entries) ?? null)
  const move = async (fallback: boolean): Promise<SwitchResult> => {
    const resume = fallback ? undefined : previous
    const id = fallback ? fullId : operationId
    const rebuilt =
      fallback && input.fullHandoff === undefined
        ? buildHandoff(
            history,
            view,
            factsOf(history, view, null, 'full', targetWindow),
            null,
            options.nameModel
          )
        : undefined
    const selected = fallback ? rebuilt : input.built
    const text =
      fallback && input.fullHandoff !== undefined
        ? input.fullHandoff
        : (rebuilt?.text ?? input.handoff)
    const selectedFacts = fallback
      ? factsOf(history, view, null, 'full', targetWindow)
      : facts
    const marker: Switched = {
      type: 'session.switched',
      formatVersion: 1,
      id: createId(),
      sessionId,
      at: Date.now(),
      from: {
        bindingId: view.bindingId,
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
      turns: { first: selectedFacts.fromTurn, last: selectedFacts.toTurn },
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
      expected: view.expected,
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
