import type { JsonValue } from '../../events/json.js'
import { unreadModelName } from '../../events/model-name.js'
import type { LogEntry } from '../../events/schema.js'
import type { ProviderId, SessionId } from '../../events/values.js'
import { advancePointers, emptyPointers } from '../../host/active-pointers.js'
import type {
  HistoryEntry,
  SessionDefinition
} from '../../host/session-store.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { projectHistory } from '../history.js'
import type { extendTurnIndex } from '../turn-index-cache.js'

export const sessionId = 'session-1' as SessionId
const incarnation = 'root' as Incarnation
export const definition: SessionDefinition = {
  sessionId,
  providerId: 'fake' as ProviderId,
  incarnation,
  settings: {},
  declaredTools: { hash: 'none', tools: [] },
  bodyVersion: 1
}
export const name = (_provider: string, model: string) => unreadModelName(model)

/** The compactions a store that saved `rows` has in its summary. */
export const savedCompactions = (rows: readonly HistoryEntry<JsonValue>[]) => {
  const last = rows.at(-1)
  if (last === undefined) return []
  const { entries, cursors, unconfirmed } = projectHistory(sessionId, {
    definition: last.definition,
    entries: [...rows],
    historyRevision: rows.length,
    resume: undefined
  })
  return entries.reduce(
    (pointers, entry) =>
      advancePointers(
        pointers,
        entry,
        cursors.get(entry.id)?.entry ?? 0,
        unconfirmed
      ),
    emptyPointers(0)
  ).compacted
}

/** A session whose history holds `log`, one event a row, read in pages of 64. */
export const fakeHost = (log: readonly LogEntry[]) => {
  const rows: HistoryEntry<JsonValue>[] = log.map((event, index) => ({
    type: 'batch',
    cursor: { entry: index + 1, eventIndex: null },
    incarnation,
    definition,
    resume: undefined,
    batch: {
      savedSeq: index + 1,
      activeTurnId: null,
      display: [{ type: 'event', key: event.id as SourceKey, event }],
      raw: [],
      ends: [],
      resume: undefined
    }
  }))
  const table = new Map<number, unknown>()
  const state = { through: rows.length, writes: 0 }
  const host = {
    historySnapshot: () => ({
      sessionId,
      segments: [
        {
          incarnation: undefined,
          base: 0,
          last: state.through,
          bindings: [],
          seeds: new Map()
        }
      ],
      historyRevision: state.through,
      through: undefined,
      definition,
      resume: undefined,
      compactions: savedCompactions(rows.slice(0, state.through)),
      tail: { incarnation, position: state.through, entry: state.through }
    }),
    prepareHistory: async () => undefined,
    guardHistoryEpoch: () => ({
      assertOpen: () => undefined,
      check: () => true,
      close: () => undefined
    }),
    *historyPages(
      view: { segments: readonly { last: number }[] },
      options: { after?: { entry: number } } = {}
    ) {
      const end = view.segments[0]?.last ?? 0
      for (let from = options.after?.entry ?? 0; from < end; from += 64)
        yield rows.slice(from, Math.min(from + 64, end))
    },
    readTurnIndexRow: (_id: SessionId, row: number) =>
      structuredClone(table.get(row)),
    saveTurnIndex: (
      _id: SessionId,
      written: readonly { id: number; value: unknown }[],
      fresh: boolean
    ) => {
      state.writes++
      if (fresh) table.clear()
      for (const row of written) table.set(row.id, structuredClone(row.value))
    }
  }
  return {
    host: host as unknown as Parameters<typeof extendTurnIndex>[0],
    table,
    state,
    rows
  }
}
