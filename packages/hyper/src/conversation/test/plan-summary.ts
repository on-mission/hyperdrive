import { unreadModelName } from '../../events/model-name.js'
import type { LogEntry } from '../../events/schema.js'
import {
  type CompactionSlice,
  planSummaryInSteps,
  type SummarizeRequest,
  summaryHandoffInSteps
} from '../summarize.js'
import { TurnIndex, type TurnIndexResult } from '../turn-index.js'
import { turnsFromEntries } from '../turns.js'
import { finishWork } from '../work.js'

/** Plans a summary of a whole log at once, with the parts its handoff needs. */
export const planSummary = (
  input: SummarizeRequest,
  log: readonly LogEntry[],
  initialBindingId: string | null,
  includePrefix = false,
  windowed?: { offset: number; index: TurnIndexResult }
) => {
  const offset = windowed?.offset ?? 0
  const index = windowed?.index ?? TurnIndex.build(log, initialBindingId)
  const plan = finishWork(
    planSummaryInSteps(
      input,
      log,
      {
        byId: new Map(log.map(entry => [entry.id, entry])),
        positions: new Map(log.map((entry, at) => [entry.id, offset + at])),
        index,
        visibleTurns: TurnIndex.activeItems(log, { index })
      },
      { includePrefix, offset }
    )
  )
  const { pivotTurn } = plan.slice
  const parts = (range?: Parameters<typeof turnsFromEntries>[6]) => [
    ...turnsFromEntries(
      log,
      initialBindingId,
      { providerId: '', settings: {} },
      { sessionId: input.sessionId },
      (_provider, model) => unreadModelName(model),
      false,
      range
    )
  ]
  const above = { above: pivotTurn }
  const below = { below: pivotTurn }
  const up = input.direction === 'up'
  return {
    ...plan,
    collapsedParts: parts(includePrefix ? undefined : up ? above : below),
    keptParts: parts(up ? below : above)
  }
}

export const summaryHandoff = (
  ...args: Parameters<typeof summaryHandoffInSteps>
) => finishWork(summaryHandoffInSteps(...args))

/** A slice as text, to check which turns and items it holds. */
export const formatSlice = (slice: CompactionSlice): string =>
  JSON.stringify(slice)
