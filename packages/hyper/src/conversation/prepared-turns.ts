import type { LogEntry } from '../events/schema.js'
import {
  type ActiveLogItem,
  TurnIndex,
  type TurnIndexResult
} from './turn-index.js'
import {
  type PlacedPart,
  type PreparedTurns,
  turnsFromEntriesInSteps
} from './turns.js'
import { finishWorkInSlices, type sliceWork } from './work.js'

type Budget = ReturnType<typeof sliceWork>

/** Index a read log in slices, or finish the index of a window of one. */
export const prepareTurns = async (
  entries: readonly LogEntry[],
  initialBindingId: string | null,
  budget: Budget,
  windowed?: { offset: number; index: TurnIndexResult }
): Promise<PreparedTurns & { visibleTurns: ActiveLogItem[] }> => {
  const offset = windowed?.offset ?? 0
  const byId = new Map<string, LogEntry>()
  const positions = new Map<string, number>()
  const builder =
    windowed === undefined ? TurnIndex.builder(initialBindingId) : undefined
  for (const [position, entry] of entries.entries()) {
    byId.set(entry.id, entry)
    positions.set(entry.id, offset + position)
    const work = builder?.pushInSteps(entry)
    if (work !== undefined) await finishWorkInSlices(work, budget)
    const pause = budget()
    if (pause !== undefined) await pause
  }
  const index =
    windowed?.index ??
    (await finishWorkInSlices(
      (builder ?? TurnIndex.builder(initialBindingId)).finishInSteps(),
      budget
    ))
  const visibleTurns = await finishWorkInSlices(
    TurnIndex.activeItemsInSteps(entries, index),
    budget
  )
  return { byId, positions, index, visibleTurns }
}

/** The parts a handoff is written from, collected in slices. */
export const handoffParts = async (
  budget: Budget,
  ...args: Parameters<typeof turnsFromEntriesInSteps>
): Promise<PlacedPart[]> => {
  const parts: PlacedPart[] = []
  args[3] = { ...args[3], toolDetails: true }
  for (const part of turnsFromEntriesInSteps(...args)) {
    if (part !== undefined) parts.push(part)
    const pause = budget()
    if (pause !== undefined) await pause
  }
  return parts
}
