import { tryit, unique } from 'radash'
import type {
  CommandRequestData,
  LogEntry,
  SummarizeResult
} from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'
import { HyperFailure } from '../failure.js'
import type { ConversationItem } from './items.js'
import {
  type ActiveLogItem,
  type IndexedConversationItem,
  type IndexedTurn,
  TurnIndex
} from './turn-index.js'
import { finishWork } from './work.js'

export const inTurnRange = (
  { item, position, late }: IndexedConversationItem,
  turns: ReadonlySet<TurnId>,
  turnless: (position: number) => boolean
): boolean =>
  item.kind === 'compaction'
    ? item.collapsedTurnIds.some(id => turns.has(id))
    : item.turnId !== null && !late
      ? turns.has(item.turnId)
      : turnless(position)

/** One item of a turn in a `CompactionSlice`. */
export type CompactionTurnItem =
  | {
      type: 'user_message'
      turnId: TurnId | null
      text: string
      images?: Extract<ConversationItem, { kind: 'message' }>['images']
    }
  | { type: 'reasoning'; turnId: TurnId; text: string }
  | {
      type: 'tool_call'
      turnId: TurnId
      toolCallId: string
      toolKind: string
      toolName: string
      subject?: string
      args: unknown
      status: string
      exitCode?: number
      files: string[]
      output: string
    }
  | {
      type: 'assistant_message'
      turnId: TurnId | null
      label?: string
      text: string
    }
  | {
      type: 'conversation_item'
      turnId: TurnId | null
      item: Exclude<ConversationItem, { kind: 'message' | 'answer' }>
      context?: string
    }

/** The turns a summarizer function is given. */
export type CompactionSlice = {
  sessionId: string
  direction: 'above' | 'below'
  pivotTurn: TurnId
  collapsedTurns: { from: TurnId; to: TurnId }
  collapsedTurnIds: TurnId[]
  /** In saved order. A turn appears again when something of it was saved after a later turn began. */
  turns: {
    turnId: TurnId | null
    items: CompactionTurnItem[]
  }[]
  filesChanged: string[]
  instructions?: string
}

const parseToolArgs = (input: string): unknown => {
  const [error, parsed] = tryit((text: string): unknown => JSON.parse(text))(
    input
  )
  return error === undefined ? parsed : input
}

export function* resolvePivotIndexInSteps(
  items: readonly ActiveLogItem[],
  byId: ReadonlyMap<string, LogEntry>,
  at: CommandRequestData['summarize']['target'],
  sessionId: string,
  cooperative = true
): Generator<void, number> {
  let index = -1
  for (const [position, item] of items.entries()) {
    if (cooperative) yield
    if (item.kind !== 'turn') continue
    if ('turnId' in at) {
      if (item.turn.id === at.turnId) index = position
    } else {
      const messages =
        item.turn.batchMessages ??
        (item.turn.you === null ? [] : [item.turn.you])
      for (const id of messages) {
        const message = byId.get(id)
        if (
          message?.type === 'message.user' &&
          (message.id === at.messageId || message.messageId === at.messageId)
        ) {
          index = position
          break
        }
        if (cooperative) yield
      }
    }
    if (index >= 0) break
  }
  if (index < 0)
    throw new HyperFailure(
      'invalid-request',
      'The target turn or message could not be found in the active conversation.',
      { sessionId }
    )
  const target = items[index]
  if (target?.kind === 'turn' && target.turn.completed === null)
    throw new HyperFailure(
      'invalid-request',
      'A running turn cannot be summarized.',
      { sessionId }
    )
  return index
}

export const resolvePivotIndex = (
  items: readonly ActiveLogItem[],
  byId: ReadonlyMap<string, LogEntry>,
  at: CommandRequestData['summarize']['target'],
  sessionId: string
): number =>
  finishWork(resolvePivotIndexInSteps(items, byId, at, sessionId, false))

export type SummaryRow = {
  position: number
  item: CompactionTurnItem
  transcript: Record<string, unknown>
  userMessage?: SummarizeResult['userMessages'][number]
}

export const conversationRow = (
  indexed: IndexedConversationItem,
  byId: ReadonlyMap<string, LogEntry>
): SummaryRow => {
  const item = indexed.item
  const original = byId.get(item.id)
  let converted: CompactionTurnItem
  let userMessage: SummaryRow['userMessage']
  if (item.kind === 'message') {
    converted = {
      type: 'user_message',
      turnId: item.turnId,
      text: item.text,
      ...(item.images === undefined ? {} : { images: item.images })
    }
    if (item.turnId !== null)
      userMessage = {
        turnId: item.turnId,
        messageId:
          original?.type === 'message.user'
            ? (original.messageId ?? original.id)
            : item.id,
        text: item.text,
        truncated: false
      }
  } else if (item.kind === 'answer')
    converted = {
      type: 'assistant_message',
      turnId: item.turnId,
      text: item.text,
      ...(item.label === undefined ? {} : { label: item.label })
    }
  else
    converted = {
      type: 'conversation_item',
      turnId: item.turnId,
      item,
      ...(item.kind === 'compaction' && indexed.context !== undefined
        ? { context: indexed.context }
        : {})
    }
  return {
    position: indexed.position,
    item: converted,
    transcript: {
      turn: item.turnId,
      id:
        item.turnId !== null &&
        item.kind === 'message' &&
        indexed.turn?.you === item.id
          ? TurnId.you(item.turnId)
          : item.turnId !== null && item.kind === 'answer'
            ? TurnId.agent(item.turnId)
            : item.id,
      entryId: item.id,
      at: original?.at ?? 0,
      ...converted,
      ...(original?.type === 'message.user' ? { steer: original.steer } : {})
    },
    ...(userMessage === undefined ? {} : { userMessage })
  }
}

type TurnSliceData = {
  turnId: TurnId
  rows: SummaryRow[]
  filesChanged: string[]
  eventIds: string[]
}

const includedTurnEvent = (entry: LogEntry): boolean =>
  entry.type !== 'raw' &&
  entry.type !== 'command' &&
  entry.type !== 'message.handover' &&
  entry.type !== 'message.held' &&
  entry.type !== 'message.released' &&
  entry.type !== 'text.delta' &&
  entry.type !== 'reasoning.delta' &&
  entry.type !== 'tool.output' &&
  entry.type !== 'message.queued' &&
  entry.type !== 'message.resolved'

/** The same ordered IDs extractTurnData returns, without constructing a transcript. */
export function* turnEventIds(
  turn: IndexedTurn,
  log: readonly LogEntry[],
  positions: ReadonlyMap<string, number>
): Generator<string | undefined> {
  if (turn.batchMessages !== undefined) yield* turn.batchMessages
  else if (turn.you !== null) yield turn.you
  const start = positions.get(turn.started) ?? 0
  const end =
    turn.completed === null
      ? log.length - 1
      : (positions.get(turn.completed) ?? start)
  for (let index = start; index <= end && index < log.length; index++) {
    const entry = log[index]!
    yield includedTurnEvent(entry) ? entry.id : undefined
  }
}

export const extractTurnData = (
  turn: IndexedTurn,
  log: readonly LogEntry[],
  positions: ReadonlyMap<string, number>,
  /** Subtracted when `positions` are absolute and `log` is a window of them. */
  offset = 0
): TurnSliceData => {
  const start = (positions.get(turn.started) ?? offset) - offset
  const end =
    turn.completed === null
      ? log.length - 1
      : (positions.get(turn.completed) ?? start + offset) - offset
  const rows: SummaryRow[] = []
  const filesChanged: string[] = []
  const eventIds: string[] = []

  if (turn.batchMessages !== undefined) eventIds.push(...turn.batchMessages)
  else if (turn.you !== null) eventIds.push(turn.you)

  const toolNumbers = new Map<string, number>()
  for (const [offset, tool] of turn.tools.entries()) {
    toolNumbers.set(tool.started, offset + 1)
  }

  const completedTools = new Map<
    string,
    Extract<LogEntry, { type: 'tool.completed' }>
  >()
  for (const entry of log.slice(start, end + 1)) {
    if (entry.type === 'tool.completed') {
      completedTools.set(entry.toolCallId, entry)
    }
  }

  for (const entry of log.slice(start, end + 1)) {
    if (includedTurnEvent(entry)) eventIds.push(entry.id)
    if (entry.type === 'reasoning.completed') {
      const item = {
        type: 'reasoning',
        turnId: turn.id,
        text: entry.text
      } as const
      const transcript = {
        turn: turn.id,
        id: `${turn.id}.reasoning`,
        entryId: entry.id,
        at: entry.at,
        type: 'reasoning',
        text: entry.text
      }
      rows.push({ position: positions.get(entry.id) ?? 0, item, transcript })
    } else if (entry.type === 'tool.started') {
      const completed = completedTools.get(entry.toolCallId)
      const files = TurnIndex.toolFiles(entry, completed)
      if (completed?.changes !== undefined) {
        for (const change of completed.changes) filesChanged.push(change.path)
      }
      const k = toolNumbers.get(entry.id) ?? 1
      const args = parseToolArgs(entry.input)
      const status = completed?.status ?? 'running'
      const exitCode =
        completed !== undefined && completed.status !== 'stopped'
          ? completed.exitCode
          : undefined
      const output = completed?.output ?? ''
      const item: CompactionTurnItem = {
        type: 'tool_call',
        turnId: turn.id,
        toolCallId: entry.toolCallId,
        toolKind: entry.kind,
        toolName: entry.name,
        ...(entry.subject === undefined ? {} : { subject: entry.subject }),
        args,
        status,
        ...(exitCode === undefined ? {} : { exitCode }),
        files,
        output
      }
      const transcript = {
        turn: turn.id,
        id: TurnId.tool(turn.id, k),
        entryId: entry.id,
        at: entry.at,
        type: 'tool_call',
        toolCallId: entry.toolCallId,
        toolKind: entry.kind,
        toolName: entry.name,
        ...(entry.subject === undefined ? {} : { subject: entry.subject }),
        args,
        status,
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(files.length > 0 ? { files } : {}),
        output
      }
      rows.push({ position: positions.get(entry.id) ?? 0, item, transcript })
    }
  }

  return {
    turnId: turn.id,
    rows,
    filesChanged,
    eventIds: unique(eventIds)
  }
}
