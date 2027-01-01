import { type NamedModel, unreadModelName } from '../events/model-name.js'
import type { LogEntry } from '../events/schema.js'
import type { SessionId } from '../events/values.js'
import type { createKeeperHost } from '../host/host.js'
import type { SessionManager } from '../manager/types.js'
import { projectHistoryInPages } from './history.js'
import { inTurnRange } from './slice.js'
import { TurnIndex, type TurnIndexResult } from './turn-index.js'
import { type TurnIndexDiagnostic, tryTurnWindow } from './turn-index-cache.js'

export { ask, openSideQuestion } from './ask.js'
export { forkSession } from './fork.js'
export { restoreTo } from './restore.js'
export { summarize, summarizeRange } from './summarize.js'
export { handoff, planSwitch, switchSession } from './switch.js'

type ConversationHost = Pick<
  ReturnType<typeof createKeeperHost>,
  'historySnapshot' | 'historyPages' | 'guardHistoryEpoch' | 'prepareHistory'
> &
  Partial<
    Pick<
      ReturnType<typeof createKeeperHost>,
      'readTurnIndexRow' | 'saveTurnIndex'
    >
  > & { requestTurnIndex?(sessionId: SessionId): void }

export const readConversation = async (
  host: ConversationHost,
  input: Parameters<SessionManager['readConversation']>[0],
  name: (provider: string, model: string) => NamedModel = (_provider, model) =>
    unreadModelName(model),
  report?: (message: string, entryId: string) => void,
  diagnose?: (diagnostic: TurnIndexDiagnostic) => void
): Promise<
  Omit<
    Awaited<ReturnType<SessionManager['readConversation']>>,
    'historyVersion' | 'activeFrom'
  >
> => {
  // A turn range reads only the part of the log it needs, from the turn
  // index, unless only the whole read can answer it exactly.
  const { readTurnIndexRow, saveTurnIndex } = host
  if (
    (input.fromTurn !== undefined || input.toTurn !== undefined) &&
    readTurnIndexRow !== undefined &&
    saveTurnIndex !== undefined
  ) {
    const part = await tryTurnWindow(
      { ...host, readTurnIndexRow, saveTurnIndex },
      input.sessionId,
      { fromTurn: input.fromTurn, toTurn: input.toTurn },
      { name, diagnose }
    )
    if (part !== undefined)
      return conversationOf(
        part.entries,
        part.index,
        part.definition,
        input,
        name,
        part.offset,
        part.facts?.model
      )
  }
  const view = await projectHistoryInPages(host, input.sessionId, report)
  return conversationOf(
    view.entries,
    TurnIndex.build(view.entries, view.initialBindingId),
    view.definition,
    input,
    name,
    0,
    undefined
  )
}

/** The turns and items of a range, from entries that begin at `offset`. */
const conversationOf = (
  entries: readonly LogEntry[],
  indexed: TurnIndexResult,
  definition: { providerId: string; settings: Record<string, unknown> },
  input: Parameters<SessionManager['readConversation']>[0],
  name: (provider: string, model: string) => NamedModel,
  offset: number,
  initial: NamedModel | undefined
): Omit<
  Awaited<ReturnType<SessionManager['readConversation']>>,
  'historyVersion' | 'activeFrom'
> => {
  const { model } = definition.settings
  const turns = TurnIndex.read(
    entries,
    input,
    {
      name,
      current: {
        provider: definition.providerId,
        model: typeof model === 'string' ? model : 'unknown'
      },
      initial
    },
    indexed
  )
  const selected = new Set(turns.map(turn => turn.id))
  const visible = TurnIndex.activeItems(entries, { index: indexed }).map(
    item =>
      item.kind === 'turn' ? item.turn.id : item.compaction.collapsedTurns.from
  )
  const firstTurn = turns[0]
  const lastTurn = turns.at(-1)
  const first = firstTurn === undefined ? -1 : visible.indexOf(firstTurn.id)
  const last = lastTurn === undefined ? -1 : visible.indexOf(lastTurn.id)
  const position = (id: (typeof visible)[number] | undefined): number => {
    const turn = indexed.turns.find(turn => turn.id === id)
    return offset + entries.findIndex(entry => entry.id === turn?.started)
  }
  const start = first <= 0 ? -Infinity : position(visible[first])
  const end =
    last < 0 || last === visible.length - 1
      ? Infinity
      : position(visible[last + 1])
  const items =
    input.fromTurn === undefined && input.toTurn === undefined
      ? indexed.items
      : first < 0
        ? []
        : indexed.items.filter(item =>
            inTurnRange(item, selected, at => at >= start && at < end)
          )
  return { turns, items: items.map(({ item }) => item) }
}
