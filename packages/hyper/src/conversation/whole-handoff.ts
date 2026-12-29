import type { NamedModel } from '../events/model-name.js'
import type { LogEntry } from '../events/schema.js'
import type { SessionId } from '../events/values.js'
import type { createKeeperHost } from '../host/host.js'
import { formatHandoffInSteps } from './format-handoff.js'
import { projectHistoryInPages } from './history.js'
import { TurnIndex } from './turn-index.js'
import { type ConversationPart, turnsFromEntriesInSteps } from './turns.js'
import { finishWorkInSlices, sliceWork } from './work.js'

/**
 * The handoff text of a whole conversation, nothing left out, handing the
 * event loop back as it is read, indexed and written. Undefined when there
 * is nothing to hand over.
 */
export const wholeHandoff = async (
  host: Pick<
    ReturnType<typeof createKeeperHost>,
    'historySnapshot' | 'historyPages'
  >,
  sessionId: SessionId,
  nameModel: (provider: string, model: string) => NamedModel,
  signal?: AbortSignal
): Promise<string | undefined> => {
  const { entries, initialBindingId, definition } = await projectHistoryInPages(
    host,
    sessionId,
    undefined,
    signal
  )
  const budget = sliceWork(signal)
  const byId = new Map<string, LogEntry>()
  const positions = new Map<string, number>()
  const builder = TurnIndex.builder(initialBindingId)
  for (const [position, entry] of entries.entries()) {
    byId.set(entry.id, entry)
    positions.set(entry.id, position)
    const work = builder.pushInSteps(entry)
    if (work !== undefined) await finishWorkInSlices(work, budget)
    const pause = budget()
    if (pause !== undefined) await pause
  }
  const index = await finishWorkInSlices(builder.finishInSteps(), budget)
  const visibleTurns = await finishWorkInSlices(
    TurnIndex.activeItemsInSteps(entries, index),
    budget
  )
  const parts: ConversationPart[] = []
  for (const part of turnsFromEntriesInSteps(
    entries,
    initialBindingId,
    definition,
    { sessionId },
    nameModel,
    false,
    undefined,
    undefined,
    { byId, positions, index, visibleTurns }
  )) {
    if (part !== undefined) parts.push(part)
    const pause = budget()
    if (pause !== undefined) await pause
  }
  if (parts.length === 0) return undefined
  return (await finishWorkInSlices(formatHandoffInSteps(parts), budget)).text
}
