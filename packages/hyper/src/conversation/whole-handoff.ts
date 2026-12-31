import type { NamedModel } from '../events/model-name.js'
import type { ImageRef, LogEntry } from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'
import { HyperFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { type ActiveStart, activeParts } from './active.js'
import { formatHandoffInSteps, type HandoffPart } from './format-handoff.js'
import { projectedPages } from './history.js'
import { type IndexedConversationItem, TurnIndex } from './turn-index.js'
import { compactedTurn, completedCompaction } from './turn-index-cache.js'
import { summaryNotice, turnFacts } from './turns.js'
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
      return entry.summary === undefined
        ? completedCompaction(entry)
          ? entry
          : undefined
        : { ...entry, summary: '' }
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

/** Names each entry that has text, apart from another saved under the same id. */
const textKeys = () => {
  const seen = new Map<string, number>()
  return (id: string): string => {
    const earlier = seen.get(id) ?? 0
    seen.set(id, earlier + 1)
    return earlier === 0 ? id : `${id}/${earlier}`
  }
}

type View = ReturnType<KeeperHost['historySnapshot']>
type PagesHost = Pick<KeeperHost, 'historyPages' | 'historyPagesTyped'>

/**
 * The handoff text of a conversation as it stood at `first`, from a read of
 * its whole log. Undefined when there is nothing to hand over. When saved history
 * is rewritten while it is read, it is read again from the start.
 */
export const wholeHandoff = async (
  host: PagesHost & Pick<KeeperHost, 'historyEpoch' | 'historySnapshot'>,
  first: View,
  nameModel: (provider: string, model: string) => NamedModel,
  signal?: AbortSignal
): Promise<string | undefined> => {
  const { sessionId, historyRevision } = first
  for (let view = first; ; ) {
    const rewritten = () => host.historyEpoch(sessionId) !== view.epoch
    try {
      const text = await handoffAt(host, view, nameModel, signal)
      if (!rewritten()) return text
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof HyperFailure &&
          (error.kind === 'cancelled' || error.kind === 'session-not-found')) ||
        !rewritten()
      )
        throw error
    }
    // Rows keep their numbers: what was saved since stays out.
    view = host.historySnapshot(sessionId, historyRevision)
  }
}

/**
 * The log is read twice, a page at a time: first for which entries the text
 * shows and in what order, then for what those entries say. Only that is
 * held, so a long log costs about the text it ends in.
 */
const handoffAt = async (
  host: PagesHost,
  view: View,
  nameModel: (provider: string, model: string) => NamedModel,
  signal?: AbortSignal
): Promise<string | undefined> => {
  const budget = sliceWork(signal)
  // Turns saved under one start id are one turn to the facts, whichever comes
  // first, so what they say holds without knowing the starts still to come.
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
  // Where an entry's text has another key than its id.
  const repeated = new Map<number, string>()
  const keyOf = textKeys()
  // Compactions the harness completed, and which turn stays active from each.
  const compactions: { turn: number; at: number; id?: string }[] = []
  let begun = 0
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
      const key = textOf(full) === undefined ? full.id : keyOf(full.id)
      // An id names its last entry, so this one is no longer a turn's start.
      if (full.type !== 'turn.started') startedAt.delete(full.id)
      let entry = outlineOf(full)
      if (entry === undefined) {
        if (!unnamed || full.turnId == null) continue
        unnamed = false
        entry = full
      }
      const at = position++
      if (key !== full.id) repeated.set(at, key)
      if (entry.type === 'turn.started') {
        unnamed = entry.turnId === undefined
        begun++
        if (!starts.has(entry.id))
          starts.set(entry.id, { id: TurnId.nth(starts.size + 1) })
        startedAt.set(entry.id, at)
        marks.push(entry)
      } else if (
        entry.type === 'session.compacted' ||
        entry.type === 'session.restored'
      )
        marks.push(entry)
      else if (entry.type === 'compaction.finished') {
        const said = entry.summary !== undefined
        const turn = compactedTurn(entry, begun)
        if (turn !== undefined)
          compactions.push({ turn, at, ...(said ? { id: entry.id } : {}) })
        if (said)
          harnessSummaries.push({ position: at, id: entry.id, loose: true })
      } else if (summaryNotice(entry))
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
  const visible = await finishWorkInSlices(
    TurnIndex.activeItemsInSteps(marks, index),
    budget
  )
  for (const item of visible) if (item.kind === 'turn') shown.add(item.turn.id)
  const compacted = compactions.findLast(({ turn: nth }) => {
    const turn = index.turns[nth - 1]
    return turn !== undefined && shown.has(turn.id)
  })

  const missing = new Map<string, Text>()
  const textFrom = (id: string, position: number): Text => {
    const text: Text = { text: '' }
    missing.set(repeated.get(position) ?? id, text)
    return text
  }
  const placed: { position: number; part: HandoffPart }[] = []
  const turns = new Map<
    TurnId,
    { messages: Text[]; final: IndexedConversationItem | null }
  >()
  const items: IndexedConversationItem[] = []
  for (const indexed of index.items) {
    const { item, turn } = indexed
    if (turn === null || !shown.has(turn.id)) {
      items.push(indexed)
      continue
    }
    const said = turns.get(turn.id) ?? { messages: [], final: null }
    turns.set(turn.id, said)
    if (item.kind === 'message')
      said.messages.push(textFrom(item.id, indexed.position))
    else if (item.kind === 'answer') said.final = indexed
  }
  for (const turn of index.turns) {
    const at = startedAt.get(turn.started)
    if (!shown.has(turn.id) || at === undefined) continue
    const { messages, final } = turns.get(turn.id) ?? {
      messages: [],
      final: null
    }
    placed.push({
      position: at,
      part: {
        kind: 'turn',
        id: turn.id,
        messages,
        final: final === null ? null : textFrom(final.item.id, final.position)
      }
    })
  }
  for (const indexed of items) {
    const { item } = indexed
    if (item.kind === 'compaction')
      placed.push({
        position: shownAt(indexed),
        part: Object.assign(textFrom(item.id, indexed.position), {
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
              ? [
                  Object.assign(textFrom(item.id, indexed.position), {
                    kind: 'message' as const
                  })
                ]
              : []
        }
      })
  }
  let start: ActiveStart | null = null
  const startTurn =
    compacted === undefined ? undefined : index.turns[compacted.turn - 1]
  if (
    compacted !== undefined &&
    startTurn !== undefined &&
    placed.some(({ part }) => part.kind === 'turn' && part.id === startTurn.id)
  ) {
    const first = visible[0]
    start = {
      turn: startTurn.id,
      at: compacted.at,
      earlier: first?.kind !== 'turn' || first.turn.id !== startTurn.id
    }
  }
  // The compaction's own stands before the turns. Of the others, only the
  // newest one is written.
  const own =
    start === null || compacted?.id === undefined
      ? undefined
      : textFrom(compacted.id, compacted.at)
  const harness = harnessSummaries.findLast(
    ({ loose, position }) =>
      position !== start?.at &&
      (loose || facts.unattachedSummaries.has(position))
  )
  if (harness !== undefined)
    placed.push({
      position: harness.position,
      part: Object.assign(textFrom(harness.id, harness.position), {
        kind: 'harness-summary' as const
      })
    })
  if (placed.length === 0) return undefined
  placed.sort((a, b) => a.position - b.position)

  const fill = async (pages: ReturnType<typeof host.historyPages>) => {
    const keyOf = textKeys()
    for await (const { entries } of projectedPages(
      view,
      pages,
      undefined,
      signal
    ))
      for (const entry of entries) {
        const said = textOf(entry)
        if (said === undefined) continue
        const key = keyOf(entry.id)
        const text = missing.get(key)
        if (text !== undefined && missing.delete(key)) Object.assign(text, said)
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
    formatHandoffInSteps(
      activeParts(
        placed.map(({ part }) => part),
        start === null ? null : { ...start, summary: own?.text }
      )
    ),
    budget
  )
  return text
}
