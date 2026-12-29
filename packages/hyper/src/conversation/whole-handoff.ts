import type { NamedModel } from '../events/model-name.js'
import type { ImageRef, LogEntry } from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'
import { HyperFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { formatHandoffInSteps, type HandoffPart } from './format-handoff.js'
import { projectedPages } from './history.js'
import { type IndexedConversationItem, TurnIndex } from './turn-index.js'
import { turnFacts } from './turns.js'
import { finishWorkInSlices, sliceWork } from './work.js'

type KeeperHost = ReturnType<typeof createKeeperHost>
type Text = { text: string; images?: readonly ImageRef[] | undefined }

/** Entry types whose text a handoff can carry, and forks, where the projection starts afresh. */
const textTypes = [
  'message.user',
  'text.completed',
  'session.compacted',
  'notice',
  'compaction.finished',
  'session.forked'
]

const textOf = (entry: LogEntry): Text | undefined => {
  switch (entry.type) {
    case 'message.user':
      return { text: entry.text, images: entry.images }
    case 'text.completed':
      return { text: entry.text }
    case 'session.compacted':
      return { text: entry.summary }
    case 'notice':
      return { text: entry.message }
    case 'compaction.finished':
      return entry.summary === undefined ? undefined : { text: entry.summary }
    default:
      return undefined
  }
}

/** What decides a handoff's shape, without what the entry says. Undefined when it decides nothing. */
const outlineOf = (entry: LogEntry): LogEntry | undefined => {
  switch (entry.type) {
    case 'message.user': {
      const { images: _images, metadata: _metadata, ...rest } = entry
      return { ...rest, text: '' }
    }
    case 'text.completed':
      return { ...entry, text: '' }
    case 'question':
      return {
        ...entry,
        questions: [
          {
            id: '',
            text: '',
            options: [],
            multiSelect: false,
            allowsText: true
          }
        ],
        request: null
      }
    case 'question.answered': {
      const { metadata: _metadata, ...rest } = entry
      return { ...rest, answers: {}, text: '' }
    }
    case 'approval.requested': {
      const { request: _request, reason: _reason, ...rest } = entry
      return { ...rest, subject: { kind: 'other', title: '' }, choices: [] }
    }
    case 'session.compacted':
      return {
        ...entry,
        summary: '',
        composedText: '',
        handoff: '',
        userMessages: [],
        filesChanged: []
      }
    case 'notice':
      return entry.kind === undefined ? undefined : { ...entry, message: '' }
    case 'compaction.finished':
      return entry.summary === undefined ? undefined : { ...entry, summary: '' }
    case 'approval.resolved':
    case 'message.resolved':
    case 'session.forked':
    case 'session.rebound':
    case 'session.restored':
    case 'session.switched':
    case 'turn.started':
    case 'turn.completed':
      return entry
    default:
      return undefined
  }
}

const shownAt = (item: IndexedConversationItem): number =>
  item.replaced?.[0] === undefined ? item.position : shownAt(item.replaced[0])

/**
 * The handoff text of a whole conversation as it stood at `view`, nothing
 * left out. Undefined when there is nothing to hand over. The log is read
 * twice, a page at a time: first for which entries the text shows and in
 * what order, then for what those entries say. Only that is held, so a long
 * log costs about the text it ends in.
 */
export const wholeHandoff = async (
  host: Pick<KeeperHost, 'historyPages' | 'historyPagesTyped'>,
  view: ReturnType<KeeperHost['historySnapshot']>,
  nameModel: (provider: string, model: string) => NamedModel,
  signal?: AbortSignal
): Promise<string | undefined> => {
  const budget = sliceWork(signal)
  const starts = new Map<string, { id: TurnId }>()
  const facts = turnFacts({
    start: starts,
    visibleIds: { has: () => true },
    model: nameModel(view.definition.providerId, 'unknown'),
    name: nameModel
  })
  let builder: ReturnType<typeof TurnIndex.builder> | undefined
  // Turns, summaries and restores, which decide the turns still shown.
  const marks: LogEntry[] = []
  const startedAt = new Map<string, number>()
  const harnessSummaries: { position: number; id: string; loose: boolean }[] =
    []
  let position = 0
  // A turn can start before its vendor id is known: the next entry carrying
  // one names it, whatever that entry is.
  let unnamed = false
  for await (const page of projectedPages(
    view,
    host.historyPages(view, { raw: false }),
    undefined,
    signal
  )) {
    builder ??= TurnIndex.builder(page.initialBindingId)
    for (const full of page.entries) {
      const pause = budget()
      if (pause !== undefined) await pause
      let entry = outlineOf(full)
      if (entry === undefined) {
        if (!unnamed || full.turnId == null) continue
        unnamed = false
        entry = full
      }
      const at = position++
      if (entry.type === 'turn.started') {
        unnamed = entry.turnId === undefined
        starts.set(entry.id, { id: TurnId.nth(starts.size + 1) })
        startedAt.set(entry.id, at)
        marks.push(entry)
      } else if (
        entry.type === 'session.compacted' ||
        entry.type === 'session.restored'
      )
        marks.push(entry)
      else if (entry.type === 'compaction.finished')
        harnessSummaries.push({ position: at, id: entry.id, loose: true })
      else if (entry.type === 'notice' && entry.kind !== 'goal-not-met')
        harnessSummaries.push({
          position: at,
          id: entry.id,
          loose: entry.kind === 'conversation-summary'
        })
      facts.push(entry, at)
      const work = builder.pushInSteps(entry)
      if (work !== undefined) await finishWorkInSlices(work, budget)
    }
  }
  if (builder === undefined) return undefined
  const index = await finishWorkInSlices(builder.finishInSteps(), budget)
  const shown = new Set<TurnId>()
  for (const item of await finishWorkInSlices(
    TurnIndex.activeItemsInSteps(marks, index),
    budget
  ))
    if (item.kind === 'turn') shown.add(item.turn.id)

  const missing = new Map<string, Text>()
  const textFrom = (id: string): Text => {
    const text: Text = { text: '' }
    missing.set(id, text)
    return text
  }
  const placed: { position: number; part: HandoffPart }[] = []
  const turns = new Map<TurnId, { messages: Text[]; answer: string | null }>()
  const items: IndexedConversationItem[] = []
  for (const indexed of index.items) {
    const { item, turn } = indexed
    if (turn === null || !shown.has(turn.id)) {
      items.push(indexed)
      continue
    }
    const said = turns.get(turn.id) ?? { messages: [], answer: null }
    turns.set(turn.id, said)
    if (item.kind === 'message') said.messages.push(textFrom(item.id))
    else if (item.kind === 'answer') said.answer = item.id
  }
  for (const turn of index.turns) {
    if (!shown.has(turn.id)) continue
    const { messages, answer } = turns.get(turn.id) ?? {
      messages: [],
      answer: null
    }
    placed.push({
      position: startedAt.get(turn.started) ?? 0,
      part: {
        kind: 'turn',
        id: turn.id,
        messages,
        final: answer === null ? null : textFrom(answer)
      }
    })
  }
  for (const indexed of items) {
    const { item } = indexed
    if (item.kind === 'compaction')
      placed.push({
        position: shownAt(indexed),
        part: Object.assign(textFrom(item.id), {
          kind: 'summary' as const,
          replaces: item.collapsedTurnIds
        })
      })
    else
      placed.push({
        position: indexed.position,
        part: {
          kind: 'between',
          items:
            item.kind === 'message'
              ? [Object.assign(textFrom(item.id), { kind: 'message' as const })]
              : []
        }
      })
  }
  // Only the newest one is written.
  const harness = harnessSummaries.findLast(
    ({ loose, position }) => loose || facts.unattachedSummaries.has(position)
  )
  if (harness !== undefined)
    placed.push({
      position: harness.position,
      part: Object.assign(textFrom(harness.id), {
        kind: 'harness-summary' as const
      })
    })
  if (placed.length === 0) return undefined
  placed.sort((a, b) => a.position - b.position)

  const fill = async (pages: ReturnType<typeof host.historyPages>) => {
    for await (const { entries } of projectedPages(
      view,
      pages,
      undefined,
      signal
    ))
      for (const entry of entries) {
        const text = missing.get(entry.id)
        if (text !== undefined && missing.delete(entry.id))
          Object.assign(text, textOf(entry))
      }
  }
  const typed = await host.historyPagesTyped(view, textTypes, false, true)
  if (typed !== undefined) await fill(typed)
  if (missing.size > 0) await fill(host.historyPages(view, { raw: false }))
  if (missing.size > 0)
    throw new HyperFailure(
      'other',
      'The conversation changed while it was read.',
      { sessionId: view.sessionId }
    )
  const { text } = await finishWorkInSlices(
    formatHandoffInSteps(placed.map(({ part }) => part)),
    budget
  )
  return text
}
