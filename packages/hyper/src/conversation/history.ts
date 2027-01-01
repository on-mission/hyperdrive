import { createHash } from 'node:crypto'
import { tryit } from 'radash'
import { identifierSchema } from '../events/id.js'
import { jsonValueSchema } from '../events/json.js'
import { type LogEntry, logEntrySchema } from '../events/schema.js'
import type { JsonValue, SessionId, SessionSettings } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import type {
  ConversationExpectation,
  HistoryBatch,
  HistoryCursor,
  HistoryEntry
} from '../host/session-store.js'
import { timeSlice } from '../host/time-slice.js'
import { sourceKeyPosition } from '../keeper/record.js'
import type { ResumeHandle } from '../providers/contract.js'
import { grokProviderId } from '../providers/grok-cli/provider-id.js'
import { Handoff, isConversationEvent } from './handoff.js'

type KeeperHost = ReturnType<typeof createKeeperHost>
type HostHistory = ReturnType<KeeperHost['readHistory']>

export const noSavedConversation =
  'This session has no saved conversation to continue.'

export const hasUserMessages = (history: HostHistory): boolean =>
  history.entries.some(
    entry =>
      entry.type === 'batch' &&
      entry.batch.display.some(({ event }) => event.type === 'message.user')
  )

export const conversationChange = <Event extends LogEntry>(
  operationId: string,
  fingerprint: string,
  event: Event,
  notice?: string
): JsonValue =>
  jsonValueSchema.parse(
    JSON.parse(JSON.stringify({ operationId, fingerprint, event, notice }))
  )

export const historyChange = (change: JsonValue) => {
  if (change === null || typeof change !== 'object' || Array.isArray(change))
    return undefined
  const { event, fingerprint, operationId, notice } = change
  const parsed = logEntrySchema.safeParse(event)
  return parsed.success &&
    typeof fingerprint === 'string' &&
    typeof operationId === 'string'
    ? {
        fingerprint,
        operationId,
        event: parsed.data,
        notice: typeof notice === 'string' ? notice : undefined
      }
    : undefined
}

/**
 * Kinds the projection reads and does not emit. The type index keeps them so
 * a typed walk still decodes the row.
 */
const keptChangeKinds = new Set([
  'quit-turn',
  'switch-result',
  'host-tools-changed',
  'vendor-tools-changed',
  'launch-settings-changed'
])

export type ProjectedTypes = {
  readonly types: readonly string[]
  /** A diagnostic raw stands in for a saved value whose type did not parse. */
  readonly diagnostic: boolean
  /** A readable raw entry whose diagnostic frame affects session state. */
  readonly rawApproval?: boolean
}

const projectedRawApproval = (entry: LogEntry): boolean =>
  entry.type === 'raw' &&
  entry.issue !== undefined &&
  savedApprovalFact(entry.frame) !== undefined

/**
 * Entry types one saved change projects to. A wrapper contributes its event
 * and, when it carries a notice, the generated notice. An unreadable change
 * is a diagnostic raw, not whatever label was stored on it.
 */
export const projectedChangeTypes = (change: JsonValue): ProjectedTypes => {
  const wrapped = historyChange(change)
  if (wrapped !== undefined) {
    const types = [wrapped.event.type]
    if (wrapped.notice !== undefined) types.push('notice')
    return {
      types,
      diagnostic: false,
      rawApproval: projectedRawApproval(wrapped.event)
    }
  }
  const parsed = logEntrySchema.safeParse(change)
  if (parsed.success)
    return {
      types: [parsed.data.type],
      diagnostic: false,
      rawApproval: projectedRawApproval(parsed.data)
    }
  const fields =
    change !== null && typeof change === 'object' && !Array.isArray(change)
      ? change
      : undefined
  const kind = fields?.['kind']
  if (typeof kind === 'string' && keptChangeKinds.has(kind))
    return { types: [kind], diagnostic: false }
  return { types: ['raw'], diagnostic: true }
}

/**
 * Entry types one saved display event projects to. The acceptance is the
 * display parse in `projectHistory`: the envelope is filled in, a missing
 * provider is reported on that failure, and a compaction id is rewritten
 * before the schema sees it. An invalid public message id is also a
 * diagnostic raw beside the event that did parse.
 */
export const projectedDisplayTypes = (
  event: object,
  providerId: string
): ProjectedTypes => {
  const fields = event as Record<string, unknown>
  const turnId = fields['turnId']
  const at = fields['at']
  const messageId = fields['messageId']
  const data: Record<string, unknown> = { ...fields }
  delete data['turnId']
  delete data['at']
  delete data['messageId']
  const publicMessageId = identifierSchema.safeParse(messageId)
  const failure = data['failure']
  const failureFields =
    failure !== null && typeof failure === 'object'
      ? (failure as Record<string, unknown>)
      : undefined
  const attemptId = data['attemptId']
  const type = data['type']
  const parsed = logEntrySchema.safeParse({
    ...data,
    ...(type === 'turn.completed' &&
    failureFields !== undefined &&
    failureFields['kind'] === 'provider-unavailable' &&
    !Object.hasOwn(failureFields, 'provider')
      ? { failure: { ...failureFields, provider: providerId } }
      : {}),
    ...((type === 'compaction.started' || type === 'compaction.finished') &&
    typeof attemptId === 'string'
      ? { turnId: turnId ?? null, attemptId: 'index' }
      : {}),
    ...(publicMessageId.success ? { messageId: publicMessageId.data } : {}),
    id: 'event-index',
    formatVersion: 1,
    sessionId: 'index',
    at
  })
  const badMessageId = messageId !== undefined && !publicMessageId.success
  if (!parsed.success) return { types: ['raw'], diagnostic: true }
  return {
    types: badMessageId ? [parsed.data.type, 'raw'] : [parsed.data.type],
    diagnostic: badMessageId,
    rawApproval: projectedRawApproval(parsed.data)
  }
}

/** Keep the record cursor for seeding and replay, but only reject newer conversation events. */
export const conversationChangedSince = (
  history: {
    historyRevision: number
    entries: readonly HistoryEntry<JsonValue>[]
  },
  revision: number
): boolean => {
  if (revision >= history.historyRevision)
    return revision !== history.historyRevision
  return history.entries.some(entry => {
    if (entry.cursor.entry <= revision) return false
    if (entry.type === 'batch')
      return entry.batch.display.some(({ event }) =>
        isConversationEvent(event.type)
      )
    const { change } = entry
    if (change === null || typeof change !== 'object' || Array.isArray(change))
      return false
    return (
      isConversationEvent(change['type']) ||
      isConversationEvent(historyChange(change)?.event.type)
    )
  })
}

export const withSessionSelection = (
  current: SessionSettings,
  selection: { model: string; settings: SessionSettings }
): SessionSettings => ({
  ...current,
  ...selection.settings,
  model: selection.model,
  settings: selection.settings
})

export const withReportedSettings = (
  settings: SessionSettings,
  reported: SessionSettings
): SessionSettings => {
  const options = reported['settings']
  return {
    ...settings,
    ...(options !== null &&
    typeof options === 'object' &&
    !Array.isArray(options)
      ? options
      : {}),
    ...reported
  }
}

/** The identity and transition are useful even when the saved body is unreadable. */
export const savedApprovalFact = (value: unknown) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return undefined
  const fields = value as Record<string, unknown>
  const event = fields['event']
  const { type, approvalId, turnId, blocking } =
    fields['type'] === undefined &&
    event !== null &&
    typeof event === 'object' &&
    !Array.isArray(event)
      ? (event as Record<string, unknown>)
      : fields
  if (
    (type !== 'approval.requested' && type !== 'approval.resolved') ||
    typeof approvalId !== 'string' ||
    approvalId.length === 0
  )
    return undefined
  return {
    type,
    approvalId,
    turnId: typeof turnId === 'string' ? turnId : undefined,
    ...(blocking === false ? { blocking: false as const } : {})
  }
}

/**
 * Settings after `rows`, continuing from `carried` when this snapshot's
 * index already folded an earlier prefix of the same incarnation. A newer
 * applied report or selection replaces that result from the definition's
 * own settings. Leaving the incarnation drops it: only the trailing run
 * counts, the same run `configuredSessionSettings` keeps.
 */
export const foldSnapshotSettings = (
  definition: HistoryEntry<JsonValue>['definition'],
  rows: readonly HistoryEntry<JsonValue>[],
  carried?: SessionSettings
): SessionSettings => {
  const { incarnation, settings } = definition
  let selected = carried ?? settings
  let options = carried?.['harnessOptions'] as
    | SessionSettings['harnessOptions']
    | undefined
  let inSuffix = carried !== undefined
  for (const row of rows) {
    if (row.incarnation !== incarnation) {
      if (!inSuffix) continue
      selected = settings
      options = undefined
      inSuffix = false
      continue
    }
    inSuffix = true
    if (row.type === 'batch') {
      const result = row.batch.settings?.findLast(
        output => output.result.kind === 'applied'
      )?.result
      if (result?.kind === 'applied')
        selected = withReportedSettings(settings, result.reported)
      continue
    }
    if (
      row.change === null ||
      typeof row.change !== 'object' ||
      Array.isArray(row.change) ||
      row.change['type'] !== 'session.selection'
    )
      continue
    const parsed = logEntrySchema.safeParse(row.change)
    if (!parsed.success || parsed.data.type !== 'session.selection') continue
    selected = withSessionSelection(settings, parsed.data)
    if (parsed.data.harnessOptions !== undefined)
      options = parsed.data.harnessOptions
  }
  if (options === undefined) return selected
  return { ...selected, harnessOptions: options }
}

/** The latest choice or harness report on the active incarnation. */
export const configuredSessionSettings = (
  history: {
    definition: HistoryEntry<JsonValue>['definition']
    entries: readonly HistoryEntry<JsonValue>[]
  },
  onInvalid?: (message: string) => void
): SessionSettings => {
  const { incarnation, settings } = history.definition
  let options: SessionSettings['harnessOptions']
  let selectedSettings: SessionSettings | undefined
  for (let i = history.entries.length - 1; i >= 0; i--) {
    const row = history.entries[i]!
    if (row.incarnation !== incarnation) break
    if (row.type === 'batch') {
      const result = row.batch.settings?.findLast(
        output => output.result.kind === 'applied'
      )?.result
      if (result?.kind === 'applied' && selectedSettings === undefined)
        selectedSettings = withReportedSettings(settings, result.reported)
    } else if (
      row.change !== null &&
      typeof row.change === 'object' &&
      !Array.isArray(row.change) &&
      row.change['type'] === 'session.selection'
    ) {
      const selected = logEntrySchema.safeParse(row.change)
      if (selected.success && selected.data.type === 'session.selection') {
        if (selectedSettings === undefined)
          selectedSettings = withSessionSelection(settings, selected.data)
        if (options === undefined && selected.data.harnessOptions !== undefined)
          options = selected.data.harnessOptions
      }
      if (!selected.success && selectedSettings === undefined)
        onInvalid?.(selected.error.message)
    }
  }
  if (options === undefined) return selectedSettings ?? settings
  return { ...(selectedSettings ?? settings), harnessOptions: options }
}

export const reportedForkEphemeral = (
  resume: ResumeHandle | undefined
): boolean | undefined => {
  const extra = resume?.extra
  if (
    extra === undefined ||
    extra === null ||
    typeof extra !== 'object' ||
    Array.isArray(extra)
  )
    return undefined
  const { ephemeral } = extra
  return typeof ephemeral === 'boolean' ? ephemeral : undefined
}

/** Keep raw frames at or before the cutoff when a fork seeds part of a batch. */
export const historyBatchThrough = <Body extends JsonValue>(
  batch: HistoryBatch<Body>,
  index: number
): HistoryBatch<Body> => {
  const display = batch.display.slice(0, index + 1)
  const cutoff = display
    .map(frame => sourceKeyPosition(frame.key))
    .findLast(anchor => anchor !== null)
  const raw =
    cutoff === undefined
      ? []
      : batch.raw.filter(frame => {
          const anchor = sourceKeyPosition(frame.key)
          return (
            anchor !== null &&
            (anchor.seq < cutoff.seq ||
              (anchor.seq === cutoff.seq && anchor.offset <= cutoff.offset))
          )
        })
  return { ...batch, display, raw, ends: [] }
}

export const eventId = (incarnation: string, key: string): string =>
  `event-${createHash('sha256').update(incarnation).update('\0').update(key).digest('hex')}`

/**
 * Grok's answer to `compact()` used to be saved as a completion also when Grok
 * never said it compacted, and nothing said so. What Grok does say carries
 * counts, so a requested one without any isn't known to have happened. Only
 * the boundary of the active conversation asks: the entry is read as saved.
 */
const isUnconfirmed = (provider: string, entry: LogEntry): boolean =>
  provider === grokProviderId &&
  entry.type === 'compaction.finished' &&
  entry.outcome === 'completed' &&
  (entry.commandId !== undefined || entry.trigger === 'manual') &&
  entry.tokensBefore === undefined &&
  entry.tokensAfter === undefined &&
  entry.durationMs === undefined

/** Adapt saved host output to the existing event schema and stable display IDs. */
type CompactionStart = Extract<LogEntry, { type: 'compaction.started' }>

export const interruptCompaction = (
  start: CompactionStart,
  at: number
): LogEntry => ({
  ...start,
  id: eventId(start.id, 'compaction/interrupted'),
  at,
  type: 'compaction.finished',
  outcome: 'interrupted',
  message: null
})

type OpenTool = {
  start: Extract<LogEntry, { type: 'tool.started' }>
  output: string[]
}

const stoppedToolId = (id: string): string => eventId(id, 'tool/stopped')

export const stopOpenTool = (
  { start, output }: OpenTool,
  at: number
): LogEntry => {
  const { sessionId, turnId, helperId, toolCallId } = start
  return {
    type: 'tool.completed',
    formatVersion: 1,
    id: stoppedToolId(start.id),
    at,
    sessionId,
    toolCallId,
    status: 'stopped',
    output: output.join(''),
    ...(start.durationMs === undefined ? {} : { durationMs: start.durationMs }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(helperId === undefined ? {} : { helperId })
  }
}

export const createHistoryProjection = () => ({
  tools: new Map<string, OpenTool>(),
  stoppedTools: new Set<string>(),
  compactions: new Map<string, CompactionStart>(),
  finishedCompactions: new Set<string>(),
  starts: new Map<string, string>(),
  handoffs: new Map<string, { id: string; mode: 'full' | 'delta' }>(),
  bindingId: undefined as string | undefined
})

/**
 * Projects one page. It stops after each row but the last, so a caller can
 * hand the event loop back inside a page.
 */
export function* projectHistoryRows(
  sessionId: string,
  history: HostHistory,
  projection = createHistoryProjection(),
  report?: (message: string, entryId: string) => void,
  toolCursors?: WeakMap<LogEntry, HistoryCursor>
) {
  const entries: LogEntry[] = []
  const cursors = new Map<string, HistoryCursor>()
  const unconfirmed = new Set<string>()
  const { starts, handoffs, compactions, finishedCompactions } = projection
  const add = (
    entry: LogEntry,
    cursor: HistoryCursor,
    incarnation: string
  ): void => {
    if (
      entry.type === 'tool.started' ||
      entry.type === 'tool.output' ||
      entry.type === 'tool.completed'
    ) {
      const key = JSON.stringify([incarnation, entry.toolCallId])
      if (entry.type === 'tool.started') {
        projection.stoppedTools.delete(key)
        projection.tools.set(key, { start: entry, output: [] })
      } else if (entry.type === 'tool.output') {
        projection.tools.get(key)?.output.push(entry.text)
      } else {
        if (projection.stoppedTools.has(key)) return
        const open = projection.tools.get(key)
        if (open !== undefined && entry.id === stoppedToolId(open.start.id))
          projection.stoppedTools.add(key)
        projection.tools.delete(key)
      }
    }
    if (entry.type === 'session.forked') {
      projection.tools.clear()
      projection.stoppedTools.clear()
      compactions.clear()
      finishedCompactions.clear()
    }
    if (entry.type === 'compaction.started')
      compactions.set(entry.attemptId, entry)
    else if (entry.type === 'compaction.finished') {
      if (finishedCompactions.has(entry.attemptId)) return
      compactions.delete(entry.attemptId)
      finishedCompactions.add(entry.attemptId)
    } else if (entry.type === 'turn.completed') {
      for (const [id, attempt] of compactions) {
        if (attempt.turnId !== null && attempt.turnId !== entry.turnId) continue
        compactions.delete(id)
        const finish = interruptCompaction(attempt, entry.at)
        entries.push(finish)
        cursors.set(finish.id, cursor)
      }
    }
    entries.push(entry)
    cursors.set(entry.id, cursor)
    if (entry.type === 'tool.started' || entry.type === 'tool.completed')
      toolCursors?.set(entry, cursor)
  }
  const rejected = (
    item: HistoryEntry<JsonValue>,
    value: JsonValue,
    id: string,
    cursor: HistoryCursor,
    at: number,
    issues: readonly { path: readonly PropertyKey[]; message: string }[],
    frame = value
  ): void => {
    const type =
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value['type']
        : undefined
    const label = typeof type === 'string' && type.length > 0 ? type : item.type
    const issue = issues
      .map(
        issue =>
          `${issue.path.map(String).join('.') || 'event'}: ${issue.message}`
      )
      .join('; ')
    try {
      report?.(`${item.definition.providerId} ${label}: ${issue}`, id)
    } catch {
      // Reporting is an observer. Preserve the event even if it throws.
    }
    add(
      { type: 'raw', formatVersion: 1, id, sessionId, at, label, frame, issue },
      cursor,
      item.incarnation
    )
  }
  const first = history.entries[0]
  let bindingId =
    projection.bindingId ?? first?.incarnation ?? history.definition.incarnation
  for (const item of history.entries) {
    if (item !== first) yield
    for (const [index, issue] of (item.decodeIssues ?? []).entries()) {
      rejected(
        item,
        issue.raw,
        eventId(
          item.incarnation,
          `unreadable/${item.cursor.entry}/${issue.part}/${index}`
        ),
        item.cursor,
        0,
        [{ path: [issue.part], message: issue.reason }]
      )
    }
    if (item.type === 'change') {
      const wrapped = historyChange(item.change)
      const parsed = logEntrySchema.safeParse(item.change)
      const stored =
        wrapped?.event ?? (parsed.success ? parsed.data : undefined)
      if (stored === undefined) {
        const change = item.change
        const object =
          change !== null &&
          typeof change === 'object' &&
          !Array.isArray(change)
            ? change
            : undefined
        if (
          object?.['kind'] === 'quit-turn' ||
          object?.['kind'] === 'switch-result' ||
          object?.['kind'] === 'host-tools-changed' ||
          object?.['kind'] === 'vendor-tools-changed' ||
          object?.['kind'] === 'launch-settings-changed'
        )
          continue
        const value = object?.['event'] ?? change
        const event = logEntrySchema.safeParse(value)
        const at = object?.['at']
        rejected(
          item,
          value,
          eventId(item.incarnation, `rejected-change/${item.cursor.entry}`),
          item.cursor,
          typeof at === 'number' && Number.isSafeInteger(at) && at >= 0
            ? at
            : 0,
          event.success
            ? [{ path: [], message: 'Invalid saved event wrapper.' }]
            : event.error.issues,
          change
        )
        continue
      }
      const ephemeral = reportedForkEphemeral(item.resume)
      const event =
        stored.type === 'session.forked' && ephemeral !== undefined
          ? { ...stored, from: { ...stored.from, ephemeral } }
          : stored
      if (wrapped !== undefined) {
        const commandId = `replacement/${wrapped.operationId}`
        if (event.type === 'session.switched')
          handoffs.set(commandId, { id: event.id, mode: event.mode })
        else if (
          event.type === 'session.restored' ||
          event.type === 'session.compacted' ||
          event.type === 'session.rebound'
        )
          handoffs.set(commandId, { id: event.id, mode: 'full' })
      }
      if (isUnconfirmed(item.definition.providerId, event))
        unconfirmed.add(event.id)
      add(event, item.cursor, item.incarnation)
      if (wrapped?.notice !== undefined) {
        const notice: LogEntry = {
          id: eventId(item.incarnation, `notice/${event.id}`),
          formatVersion: 1,
          sessionId,
          at: event.at,
          type: 'notice',
          message: wrapped.notice
        }
        entries.push(notice)
        cursors.set(notice.id, item.cursor)
      }
      if (event.type === 'session.forked') bindingId = event.sessionId
      else if (event.type === 'session.switched') bindingId = event.to.bindingId
      else if (
        event.type === 'session.restored' ||
        event.type === 'session.compacted' ||
        event.type === 'session.rebound'
      )
        bindingId = event.toBindingId
      continue
    }
    for (const start of item.batch.starts ?? []) {
      if (start.commandId !== undefined)
        starts.set(`${item.incarnation}/${start.turnId}`, start.commandId)
    }
    for (const [eventIndex, display] of item.batch.display.entries()) {
      const { turnId } = display.event
      const { at, messageId, ...data } = display.event
      const publicMessageId = identifierSchema.safeParse(messageId)
      const failure = data['failure']
      const parsed = logEntrySchema.safeParse({
        ...data,
        ...(data.type === 'turn.completed' &&
        typeof failure === 'object' &&
        failure !== null &&
        'kind' in failure &&
        failure.kind === 'provider-unavailable' &&
        !('provider' in failure)
          ? { failure: { ...failure, provider: item.definition.providerId } }
          : {}),
        ...((data.type === 'compaction.started' ||
          data.type === 'compaction.finished') &&
        typeof data['attemptId'] === 'string'
          ? {
              turnId: turnId ?? null,
              attemptId: eventId(
                item.incarnation,
                `compaction/${data['attemptId']}`
              )
            }
          : {}),
        ...(publicMessageId.success ? { messageId: publicMessageId.data } : {}),
        id: eventId(item.incarnation, display.key),
        formatVersion: 1,
        sessionId,
        at
      })
      const cursor = { ...item.cursor, eventIndex }
      if (!parsed.success) {
        rejected(
          item,
          jsonValueSchema.parse(JSON.parse(JSON.stringify(display.event))),
          eventId(item.incarnation, display.key),
          cursor,
          Number.isSafeInteger(at) && at >= 0 ? at : 0,
          parsed.error.issues
        )
        continue
      }
      if (isUnconfirmed(item.definition.providerId, parsed.data))
        unconfirmed.add(parsed.data.id)
      add(parsed.data, cursor, item.incarnation)
      if (messageId !== undefined && !publicMessageId.success) {
        const original = jsonValueSchema.parse(
          JSON.parse(JSON.stringify(display.event))
        )
        rejected(
          item,
          original,
          eventId(item.incarnation, `message-id/${display.key}`),
          cursor,
          parsed.data.at,
          publicMessageId.error.issues.map(issue => ({
            path: ['messageId', ...issue.path],
            message: issue.message
          }))
        )
      }
      const turn = parsed.data
      if (turn.type !== 'turn.started') continue
      const commandId = starts.get(`${item.incarnation}/${turn.turnId}`)
      starts.delete(`${item.incarnation}/${turn.turnId}`)
      const handoff =
        commandId === undefined ? undefined : handoffs.get(commandId)
      if (handoff === undefined) continue
      if (commandId !== undefined) handoffs.delete(commandId)
      // The marker is derived from two committed facts, so a crash after
      // delivering the prompt cannot expose it as an ordinary turn.
      const marker: LogEntry = {
        type: 'session.handoff',
        formatVersion: 1,
        id: eventId(item.incarnation, `handoff/${handoff.id}`),
        sessionId,
        at: turn.at,
        switchEntryId: handoff.id,
        turnStartedId: turn.id,
        mode: handoff.mode
      }
      entries.push(marker)
      cursors.set(marker.id, { ...item.cursor, eventIndex })
    }
  }
  projection.bindingId = bindingId
  const expected: ConversationExpectation = {
    incarnation: history.definition.incarnation,
    historyRevision: history.historyRevision
  }
  return {
    entries,
    cursors,
    /** Compactions among them not known to have happened, by entry id. */
    unconfirmed,
    initialBindingId: first?.incarnation ?? history.definition.incarnation,
    bindingId,
    resume: history.resume,
    expected,
    definition: {
      ...history.definition,
      settings: configuredSessionSettings(history)
    }
  }
}

export const projectHistory = (
  ...input: Parameters<typeof projectHistoryRows>
) => {
  const rows = projectHistoryRows(...input)
  for (;;) {
    const row = rows.next()
    if (row.done) return row.value
  }
}

type Snapshot = ReturnType<KeeperHost['historySnapshot']>

/** Saved rows changed in place while they were being read. */
class HistoryRewritten extends HyperFailure {
  constructor(sessionId: string) {
    super('other', 'The conversation changed while it was read.', { sessionId })
  }
}

/** What reading at one epoch needs of a host. */
export type EpochReads =
  | 'historySnapshot'
  | 'guardHistoryEpoch'
  | 'prepareHistory'

/** One snapshot to read, and the check that its saved rows are still those. */
export type SnapshotRead = {
  view: Snapshot
  /** Throws once a row was rewritten. Call it right after each page is taken. */
  check: () => void
}

/**
 * Reads one snapshot across event-loop turns. A rewrite of saved rows starts
 * the read again from a fresh snapshot, so rows of two versions never meet.
 * Rows appended meanwhile lie past the snapshot's end and restart nothing.
 */
export const readOneEpoch = async <Result>(
  host: Pick<KeeperHost, EpochReads>,
  sessionId: SessionId,
  read: (at: SnapshotRead) => Promise<Result>
): Promise<Result> => {
  const slice = timeSlice()
  for (;;) {
    const view = host.historySnapshot(sessionId)
    const guard = host.guardHistoryEpoch(sessionId, view.epoch)
    try {
      const result = await read({
        view,
        check: () => {
          if (!guard.check()) throw new HistoryRewritten(sessionId)
        }
      })
      if (guard.check()) return result
    } catch (error) {
      // A row half rewritten can fail to decode before the check sees it.
      if (error instanceof HyperFailure && error.kind === 'cancelled')
        throw error
      const [unreadable, same] = tryit(() => guard.check())()
      if (unreadable !== undefined || same) throw error
    } finally {
      guard.close()
    }
    // A repair of saved history may still be under way.
    await host.prepareHistory(sessionId)
    await slice()
  }
}

/**
 * Refuse when the conversation moved on since `source`: its agent was
 * replaced, saved rows were rewritten, or a conversation entry was appended.
 * Reads only the rows appended since.
 */
export const recheckHistory = async (
  host: Pick<KeeperHost, 'historySnapshot' | 'historyPages'>,
  sessionId: SessionId,
  source: Snapshot,
  signal?: AbortSignal
): Promise<ConversationExpectation> => {
  const stale = () =>
    new HyperFailure('invalid-request', Handoff.staleMessage, {
      refusal: 'stale-handoff',
      sessionId
    })
  signal?.throwIfAborted()
  const current = host.historySnapshot(sessionId)
  const { historyRevision, epoch } = current
  const { incarnation } = current.definition
  if (
    incarnation !== source.definition.incarnation ||
    epoch !== source.epoch ||
    historyRevision < source.historyRevision
  )
    throw stale()
  if (historyRevision > source.historyRevision) {
    const slice = timeSlice()
    for (const entries of host.historyPages(current, {
      raw: false,
      after: { entry: source.historyRevision, eventIndex: null }
    })) {
      signal?.throwIfAborted()
      if (
        conversationChangedSince(
          { historyRevision, entries },
          source.historyRevision
        )
      )
        throw stale()
      await slice()
    }
    signal?.throwIfAborted()
  }
  return { incarnation, historyRevision, epoch }
}

/** projectHistory over a snapshot's pages, handing the event loop back between them. */
export async function* projectedPages(
  view: ReturnType<KeeperHost['historySnapshot']>,
  pages: ReturnType<KeeperHost['historyPages']>,
  report?: (message: string, entryId: string) => void,
  signal?: AbortSignal,
  check?: () => void,
  toolCursors?: WeakMap<LogEntry, HistoryCursor>
): AsyncGenerator<
  ReturnType<typeof projectHistory> & {
    rows: readonly HistoryEntry<JsonValue>[]
  }
> {
  const projection = createHistoryProjection()
  const slice = timeSlice()
  for (const page of pages) {
    check?.()
    if (signal?.aborted) throw new HyperFailure('cancelled', 'The reader left.')
    if (page.length > 0)
      yield {
        rows: page,
        ...projectHistory(
          view.sessionId,
          {
            entries: page,
            historyRevision: view.historyRevision,
            definition: view.definition,
            resume: view.resume
          },
          projection,
          report,
          toolCursors
        )
      }
    await slice()
  }
  if (signal?.aborted) throw new HyperFailure('cancelled', 'The reader left.')
}

/** Whether a row says what the session's settings are. */
export const changesSettings = (row: HistoryEntry<JsonValue>): boolean =>
  row.type === 'batch'
    ? row.batch.settings !== undefined && row.batch.settings.length > 0
    : row.change !== null &&
      typeof row.change === 'object' &&
      !Array.isArray(row.change) &&
      row.change['type'] === 'session.selection'

/**
 * The whole log at one snapshot, read in pages. `follow` is called at the
 * start of each read, again when a rewrite restarts it.
 */
export const projectHistoryInPages = async (
  host: Pick<KeeperHost, EpochReads | 'historyPages'>,
  sessionId: string,
  report?: (message: string, entryId: string) => void,
  signal?: AbortSignal,
  follow?: () => (
    rows: readonly HistoryEntry<JsonValue>[],
    part: ReturnType<typeof projectHistory>
  ) => void
) =>
  readOneEpoch(host, sessionId as SessionId, async ({ view, check }) => {
    const onPage = follow?.()
    const entries: LogEntry[] = []
    const unconfirmed = new Set<string>()
    let initialBindingId: string | undefined
    let bindingId: string | undefined
    let settingsRows: HistoryEntry<JsonValue>[] = []
    for await (const part of projectedPages(
      view,
      host.historyPages(view, { raw: false }),
      report,
      signal,
      check
    )) {
      initialBindingId ??= part.initialBindingId
      bindingId = part.bindingId
      for (const entry of part.entries) entries.push(entry)
      for (const id of part.unconfirmed) unconfirmed.add(id)
      for (const row of part.rows)
        if (row.incarnation !== view.definition.incarnation) settingsRows = []
        else if (changesSettings(row)) settingsRows.push(row)
      onPage?.(part.rows, part)
    }
    const { definition } = view
    return {
      source: view,
      entries,
      unconfirmed,
      initialBindingId: initialBindingId ?? definition.incarnation,
      bindingId: bindingId ?? definition.incarnation,
      /** As the agent was started. */
      definition,
      /** With the selection made since. */
      configured: {
        ...definition,
        settings: configuredSessionSettings({
          definition,
          entries: settingsRows
        })
      }
    }
  })
