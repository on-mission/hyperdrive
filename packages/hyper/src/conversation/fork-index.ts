import type { LogEntry } from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'
import type { SessionId } from '../events/values.js'
import type { createKeeperHost } from '../host/host.js'
import type { HistoryCursor } from '../host/session-store.js'
import { backgroundTurn } from '../host/time-slice.js'
import { projectHistory, readOneEpoch, type SnapshotRead } from './history.js'

type Host = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'historySnapshot'
  | 'historyPages'
  | 'guardHistoryEpoch'
  | 'prepareHistory'
  | 'readForkIndexRow'
  | 'saveForkIndexRows'
>

type ForkTurn = {
  id: TurnId
  bindingId: string
  vendorTurnId: string | null
  completed: string | null
  cursor: HistoryCursor | null
  ambiguous?: true
}

type Progress = {
  epoch: string
  version?: string
  /** Last consumed row, and number of entries consumed inside it. */
  row: number
  offset: number
  turns: number
  bindingId: string | null
  active: ForkTurn | null
}

type SavedRow = { id: number; value: unknown }
const numberOf = (id: TurnId) => Number(id.slice(1))
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object'
const progressOf = (value: unknown): Progress | undefined =>
  object(value) &&
  typeof value['epoch'] === 'string' &&
  typeof value['row'] === 'number' &&
  typeof value['offset'] === 'number' &&
  typeof value['turns'] === 'number'
    ? (value as Progress)
    : undefined

const readTurn = (
  host: Pick<Host, 'readForkIndexRow'>,
  sessionId: SessionId,
  id: TurnId
) => {
  const row = host.readForkIndexRow(sessionId, numberOf(id))
  if (
    !object(row) ||
    row['id'] !== id ||
    typeof row['bindingId'] !== 'string' ||
    (row['vendorTurnId'] !== null && typeof row['vendorTurnId'] !== 'string') ||
    (row['completed'] !== null && typeof row['completed'] !== 'string') ||
    (row['completed'] !== null &&
      (!object(row['cursor']) || typeof row['cursor']['entry'] !== 'number'))
  )
    return undefined
  return row as ForkTurn
}

export const indexedForkTurn = (
  host: Pick<Host, 'readForkIndexRow'>,
  view: Pick<SnapshotRead['view'], 'sessionId' | 'version' | 'epoch'>,
  id: TurnId
): ForkTurn | null | undefined => {
  const head = progressOf(host.readForkIndexRow(view.sessionId, 0))
  if (
    head === undefined ||
    head.epoch !== view.epoch ||
    head.version !== view.version
  )
    return undefined
  if (numberOf(id) > head.turns) return null
  return readTurn(host, view.sessionId, id)
}

const nextBinding = (event: LogEntry): string | undefined => {
  switch (event.type) {
    case 'session.forked':
      return event.sessionId
    case 'session.switched':
      return event.to.bindingId
    case 'session.compacted':
    case 'session.restored':
    case 'session.rebound':
      return event.toBindingId
    default:
      return undefined
  }
}

/**
 * A fork only needs the turn number, binding and completion. In particular
 * no messages, tool results or completed compaction ids belong in progress.
 * The projection never synthesizes a turn start or completion. Its carried
 * state can affect which tagged tool or compaction events are emitted, so
 * an unbound turn that could learn its vendor id there is left for the
 * bounded canonical fallback.
 */
const accept = (
  state: Progress,
  event: LogEntry,
  cursor: HistoryCursor | null
): ForkTurn | undefined => {
  const binding = nextBinding(event)
  if (binding !== undefined) {
    state.bindingId = binding
    return
  }
  if (event.type === 'turn.started') {
    const turn: ForkTurn = {
      id: TurnId.nth(++state.turns),
      bindingId: state.bindingId!,
      vendorTurnId: event.turnId ?? null,
      completed: null,
      cursor: null
    }
    state.active = turn
    return { ...turn }
  }
  const active = state.active
  if (active === null) return
  if (event.type === 'message.user' && event.batchId !== undefined) return
  if (active.vendorTurnId === null && event.turnId != null) {
    switch (event.type) {
      case 'message.resolved':
        if (event.outcome !== 'delivered') {
          active.vendorTurnId = event.turnId
          break
        }
        active.ambiguous = true
        return { ...active }
      case 'tool.completed':
      case 'compaction.finished':
        active.ambiguous = true
        return { ...active }
      default:
        active.vendorTurnId = event.turnId
    }
  }
  if (
    event.type !== 'turn.completed' ||
    (event.turnId !== undefined && event.turnId !== active.vendorTurnId)
  )
    return
  state.active = null
  return { ...active, completed: event.id, cursor }
}

export const prepareForkIndex = (
  host: Host,
  sessionId: SessionId,
  checkBackground: () => void,
  requested: ReadonlySet<TurnId> = new Set()
): Promise<void> =>
  readOneEpoch(
    {
      historySnapshot: id => host.historySnapshot(id, undefined, true),
      guardHistoryEpoch: host.guardHistoryEpoch,
      prepareHistory: host.prepareHistory
    },
    sessionId,
    async ({ view, check }) => {
      const saved = progressOf(host.readForkIndexRow(sessionId, 0))
      const repair =
        saved?.version !== undefined &&
        saved.epoch === view.epoch &&
        [...requested].some(
          id =>
            numberOf(id) <= saved.turns &&
            readTurn(host, sessionId, id) === undefined
        )
      if (
        !repair &&
        saved?.epoch === view.epoch &&
        saved.version === view.version
      )
        return
      const state: Progress =
        !repair &&
        saved !== undefined &&
        saved.epoch === view.epoch &&
        saved.row <= view.historyRevision
          ? { ...saved }
          : {
              epoch: view.epoch,
              row: 0,
              offset: 0,
              turns: 0,
              bindingId: null,
              active: null
            }

      delete state.version
      let rows: SavedRow[] = []
      let pagesSinceWrite = 0
      const write = async (publish = false) => {
        check()
        checkBackground()
        host.saveForkIndexRows(sessionId, [
          ...rows,
          {
            id: 0,
            value: publish ? { ...state, version: view.version } : state
          }
        ])
        rows = []
        pagesSinceWrite = 0
        if (!publish) await backgroundTurn()
      }

      // A crash or a park after a release burst resumes in that same row.
      const afterRow = state.offset === 0 ? state.row : state.row - 1
      const pages = host.historyPages(view, {
        raw: false,
        rowsPerPage: 8,
        parts: true,
        after: { entry: afterRow, eventIndex: null }
      })
      try {
        for (const page of pages) {
          check()
          checkBackground()
          for (const row of page) {
            const position = row.cursor.entry
            const part = projectHistory(sessionId, { ...view, entries: [row] })
            state.bindingId ??= part.initialBindingId
            const consumed = position === state.row ? state.offset : 0
            for (
              let offset = consumed;
              offset < part.entries.length;
              offset++
            ) {
              const entry = part.entries[offset]!
              const turn = accept(
                state,
                entry,
                part.cursors.get(entry.id) ?? null
              )
              if (turn !== undefined)
                rows.push({ id: numberOf(turn.id), value: turn })
              state.row = position
              state.offset = offset + 1
              if (rows.length === 128) {
                await write()
                checkBackground()
              }
            }
            state.row = position
            state.offset = 0
          }
          if (++pagesSinceWrite >= 16) await write()
          else await backgroundTurn()
        }
      } finally {
        pages.return(undefined)
      }
      state.row = view.historyRevision
      await write(true)
    }
  )
