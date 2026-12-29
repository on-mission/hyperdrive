import type { DatabaseSync } from 'node:sqlite'
import { grokProviderId } from '../../providers/grok-cli/provider-id.js'
import {
  finishBackgroundTasks,
  finishHostedWrapper,
  freshToolMemory,
  hostCompletion,
  seedOpenCall
} from '../../providers/grok-cli/tools.js'
import { literalRawHistory, RawHistoryCodec } from '../raw-history-codec.js'
import { decodeSavedValue } from '../saved-value.js'
import {
  deferHistoryRepair,
  markHistoryRepairChanged,
  providerBindings,
  repairRows
} from './deferred-repair.js'
import type { StoreStep } from './index.js'
import { encodeLike, exists } from './values.js'

/**
 * Step 11 repairs a Grok fold bug. Grok starts a host tool as `use_tool` and
 * finishes it on a later update the fold dropped, and a monitor's end arrives
 * as a task notice the fold did not read. The saved summary then counted the
 * call open forever, which refused switching. For each call still open in the
 * summary, a deferred repair adds the tool.completed the fixed fold makes,
 * clears the summary and removes the tool from settled memory before
 * reattach. A call the record does not show ended stays open.
 */

type Fields = Record<string, unknown>

type End = {
  status: string
  output: string
  exitCode?: number
  turnId: string
}

type Start = {
  binding: string
  position: number
  offset: number
  turnId: string
}

type RawFrame = { binding: string | undefined; frame: unknown }

const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const displayOf = (value: unknown): unknown[] | undefined => {
  const batch = isFields(value) ? value['batch'] : undefined
  return isFields(value) &&
    value['type'] === 'batch' &&
    isFields(batch) &&
    Array.isArray(batch['display'])
    ? batch['display']
    : undefined
}

const toolEvent = (item: unknown, type: string): Fields | undefined => {
  const event = isFields(item) ? item['event'] : undefined
  return isFields(event) &&
    event['type'] === type &&
    typeof event['toolCallId'] === 'string'
    ? event
    : undefined
}

/** A display item's source key with its kind replaced. */
const keyOfKind = (key: unknown, kind: string): string | undefined => {
  if (typeof key !== 'string') return undefined
  const parts: unknown = JSON.parse(key)
  if (!Array.isArray(parts) || parts[5] !== 'tool.started') return undefined
  return JSON.stringify(parts.with(5, kind))
}

/** Methods the live fold reads a session update from. */
const sessionMethods = new Set([
  'session/update',
  '_x.ai/session/update',
  '_x.ai/session_notification'
])

const updateOf = (frame: unknown): Fields | undefined => {
  if (!isFields(frame)) return undefined
  const method = frame['method']
  if (typeof method !== 'string' || !sessionMethods.has(method))
    return undefined
  const params = isFields(frame['params']) ? frame['params'] : undefined
  const update = isFields(params?.['update'])
    ? params['update']
    : isFields(frame['update'])
      ? frame['update']
      : undefined
  return update
}

const bindingOf = (key: unknown): string | undefined => {
  if (typeof key !== 'string') return undefined
  try {
    const parts: unknown = JSON.parse(key)
    return Array.isArray(parts) && typeof parts[0] === 'string'
      ? parts[0]
      : undefined
  } catch {
    return undefined
  }
}

const rawFrames = (value: unknown): RawFrame[] => {
  const list = Array.isArray(value) ? value : isFields(value) ? [value] : []
  return list.flatMap(item => {
    if (!isFields(item)) return []
    return [
      {
        binding: bindingOf(item['key']),
        frame: 'frame' in item ? item['frame'] : item
      }
    ]
  })
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/** A background task that has finished, not one that is still running. */
const finishedTask = (value: unknown): boolean => {
  const task = isFields(value) ? value : undefined
  if (task === undefined) return false
  const status = (text(task['status']) ?? '').toLowerCase()
  if (status === 'running' || status === 'pending' || status === 'in_progress')
    return false
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'error' ||
    status === 'killed' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    status === 'stopped' ||
    task['completed'] === true ||
    text(task['signal']) !== undefined ||
    typeof task['exit_code'] === 'number' ||
    typeof task['exitCode'] === 'number' ||
    text(task['ended_at']) !== undefined ||
    text(task['endedAt']) !== undefined
  )
}

/**
 * The only frames that end a call: the hosted tool's own completion, Grok's
 * `_x.ai/task_completed`, or a `background_tasks` entry that has finished.
 * A hosted completion and a background-task notice count only under the
 * methods the live fold reads. The same payload under any other method is
 * not evidence. `_x.ai/task_completed` is its own method.
 */
const eventsFrom = (
  frame: unknown,
  memory: ReturnType<typeof freshToolMemory>
) => {
  const body = isFields(frame) ? frame : undefined
  if (body?.['method'] === '_x.ai/task_completed')
    return finishBackgroundTasks(memory, frame)
  const update = updateOf(frame)
  if (
    update?.['sessionUpdate'] === 'tool_call_update' &&
    hostCompletion(update)
  )
    return finishHostedWrapper(memory, update)
  const tasks = update?.['tasks']
  return update?.['sessionUpdate'] === 'background_tasks' &&
    Array.isArray(tasks) &&
    tasks.some(finishedTask)
    ? finishBackgroundTasks(memory, frame)
    : []
}

/** Takes repaired calls out of a saved tool memory and remembers that they ended. */
const forgetMemory = (
  memory: Fields,
  ids: ReadonlySet<string>
): Fields | undefined => {
  const list = memory['tools']
  if (!Array.isArray(list)) return undefined
  let changed = false
  const tools = list.filter(item => {
    const id = isFields(item) ? item['id'] : undefined
    if (typeof id !== 'string' || !ids.has(id)) return true
    changed = true
    return false
  })
  const continues = Array.isArray(memory['continues'])
    ? memory['continues'].filter(id => {
        if (typeof id !== 'string' || !ids.has(id)) return true
        changed = true
        return false
      })
    : undefined
  const stopped = new Set(
    Array.isArray(memory['stopped'])
      ? memory['stopped'].filter((id): id is string => typeof id === 'string')
      : []
  )
  for (const item of list) {
    const id = isFields(item) ? item['id'] : undefined
    if (typeof id !== 'string' || !ids.has(id) || stopped.has(id)) continue
    stopped.add(id)
    changed = true
  }
  if (!changed) return undefined
  return {
    ...memory,
    tools,
    ...(continues === undefined ? {} : { continues }),
    ...(stopped.size === 0 ? {} : { stopped: [...stopped] })
  }
}

const forgetBody = (value: unknown, ids: ReadonlySet<string>): unknown => {
  if (!isFields(value) || !isFields(value['tools'])) return value
  const tools = forgetMemory(value['tools'], ids)
  return tools === undefined ? value : { ...value, tools }
}

const forgetBoundary = (value: unknown, ids: ReadonlySet<string>): unknown => {
  if (!isFields(value)) return value
  let next: Fields | undefined
  for (const key of ['body', 'replayBody']) {
    const patched = forgetBody(value[key], ids)
    if (patched === value[key]) continue
    next = { ...(next ?? value), [key]: patched }
  }
  return next ?? value
}

/** The settled Grok body is what a reattach restores. History does not keep it. */
const forgetSavedTools = (db: DatabaseSync, ids: ReadonlySet<string>): void => {
  if (!exists(db, 'state')) return
  const row = db.prepare('SELECT rowid AS k, value AS v FROM state').get()
  const original = row?.['v'] as Uint8Array | null | undefined
  if (original == null) return
  const state = decodeSavedValue(original)
  if (!isFields(state)) return
  let next: Fields | undefined
  const boundaries = state['settled']
  if (Array.isArray(boundaries)) {
    const settled = boundaries.map(item => forgetBoundary(item, ids))
    if (settled.some((item, index) => item !== boundaries[index]))
      next = { ...(next ?? state), settled }
  }
  for (const key of ['resumeBase', 'restart']) {
    const slot = state[key]
    if (!isFields(slot)) continue
    const body = forgetBody(slot['body'], ids)
    if (body === slot['body']) continue
    next = { ...(next ?? state), [key]: { ...slot, body } }
  }
  if (next === undefined) return
  db.prepare('UPDATE state SET value = ? WHERE rowid = ?').run(
    encodeLike(original, next),
    row?.['k'] as number
  )
}

const isStartFrame = (frame: unknown, id: string): boolean => {
  const update = updateOf(frame)
  return (
    update?.['sessionUpdate'] === 'tool_call' && update['toolCallId'] === id
  )
}

const openToolHead = (db: DatabaseSync) => {
  const row = db
    .prepare('SELECT rowid AS k, value AS v FROM history_head')
    .get()
  const bytes = row?.['v'] as Uint8Array | null | undefined
  if (bytes == null) return undefined
  const summary = decodeSavedValue(bytes)
  if (!isFields(summary) || !(summary['openTools'] instanceof Set))
    return undefined
  return {
    key: Number(row?.['k']),
    bytes,
    summary,
    tools: summary['openTools']
  }
}

const openGrokCalls = (db: DatabaseSync) => {
  const bindings = providerBindings(db, grokProviderId)
  if (bindings.length === 0 || !exists(db, 'history_head')) return undefined
  const tools = openToolHead(db)?.tools
  const ids = [...(tools ?? [])].filter(
    (id): id is string => typeof id === 'string' && id.length > 0
  )
  return ids.length === 0 ? undefined : { bindings, ids }
}

export function* repairGrokFinishedTools(
  db: DatabaseSync,
  reportUnreadable?: (position: number) => void
): Generator<void, boolean> {
  const pendingRepair = openGrokCalls(db)
  if (pendingRepair === undefined || !exists(db, 'history')) return false
  const { bindings, ids } = pendingRepair
  const openIds = new Set(ids)
  const bindingSet = new Set(bindings)
  const started = new Map<string, Start>()
  const already = new Set<string>()
  // A later start of a reused id is a new call. A completion before it
  // does not close that call.
  const note = (
    item: unknown,
    position: number,
    offset: number,
    binding: string
  ) => {
    if (!bindingSet.has(binding)) return
    const start = toolEvent(item, 'tool.started')
    const completed = toolEvent(item, 'tool.completed')
    if (start !== undefined && openIds.has(start['toolCallId'] as string)) {
      const id = start['toolCallId'] as string
      already.delete(id)
      started.set(id, {
        binding,
        position,
        offset,
        turnId: typeof start['turnId'] === 'string' ? start['turnId'] : ''
      })
    }
    if (
      completed === undefined ||
      !openIds.has(completed['toolCallId'] as string)
    )
      return
    const id = completed['toolCallId'] as string
    const open = started.get(id)
    const after =
      open !== undefined &&
      (open.position < position ||
        (open.position === position && open.offset <= offset))
    if (!after) return
    already.add(id)
    started.delete(id)
  }
  const noteRow = (position: number, binding: string, value: Uint8Array) => {
    if (!bindingSet.has(binding)) return
    for (const [offset, item] of (
      displayOf(decodeSavedValue(value)) ?? []
    ).entries())
      note(item, position, offset, binding)
  }
  // A covered type index names the rows. An untyped log is walked in
  // position order, fetching values only for Grok bindings.
  const markRow = exists(db, 'history_type_mark')
    ? db.prepare('SELECT position FROM history_type_mark').get()
    : undefined
  const endRow = db.prepare('SELECT MAX(position) AS n FROM history').get()
  const typed = markRow === undefined ? -1 : Number(markRow['position'])
  const end = endRow?.['n'] == null ? 0 : Number(endRow['n'])
  const readHistory = db.prepare(
    'SELECT binding, value FROM history WHERE position = ?'
  )
  if (exists(db, 'history_type') && typed >= end) {
    const starts = repairRows(
      db,
      'SELECT DISTINCT position FROM history_type WHERE type = ? AND position > ?',
      ['tool.started']
    )
    const ends = repairRows(
      db,
      'SELECT DISTINCT position FROM history_type WHERE type = ? AND position > ?',
      ['tool.completed']
    )
    let start = starts.next().value
    let end = ends.next().value
    while (start !== undefined || end !== undefined) {
      const a = start === undefined ? Infinity : Number(start['position'])
      const b = end === undefined ? Infinity : Number(end['position'])
      const position = Math.min(a, b)
      const row = readHistory.get(position)
      if (row !== undefined)
        noteRow(position, row['binding'] as string, row['value'] as Uint8Array)
      if (a === position) start = starts.next().value
      if (b === position) end = ends.next().value
      yield
    }
  } else {
    for (const row of repairRows(
      db,
      'SELECT position, binding FROM history WHERE position > ?',
      []
    )) {
      const position = Number(row['position'])
      const binding = String(row['binding'])
      if (bindingSet.has(binding)) {
        const value = readHistory.get(position)?.['value']
        if (value !== undefined) noteRow(position, binding, value as Uint8Array)
      }
      yield
    }
  }
  const splices = new Map<string, End>()
  const pending = new Set(started.keys())
  if (pending.size > 0 && exists(db, 'history_raw')) {
    const earliest = Math.min(
      ...[...started.values()].map(call => call.position)
    )
    const passed = new Set<string>()
    // Step 11 can run eagerly on a pre-13 store or lazily on a current one.
    const hasCodec = db
      .prepare('PRAGMA table_info(history_raw)')
      .all()
      .some(column => column['name'] === 'codec')
    const readRaw = db.prepare(
      `SELECT value, ${hasCodec ? 'codec' : `${literalRawHistory} AS codec`}
       FROM history_raw WHERE position = ?`
    )
    const codec = new RawHistoryCodec(db)
    let reported = false
    for (const row of repairRows(
      db,
      `SELECT history_raw.position AS position, history.binding FROM history_raw
       LEFT JOIN history USING (position) WHERE history_raw.position > ?`,
      [],
      earliest - 1
    )) {
      if (pending.size === 0) break
      const position = Number(row['position'])
      yield
      if (typeof row['binding'] === 'string' && !bindingSet.has(row['binding']))
        continue
      const raw = readRaw.get(position)
      if (raw === undefined) continue
      let evidence: unknown
      try {
        const bytes = codec.decode(raw['value'] as Uint8Array, raw['codec'])
        evidence = decodeSavedValue(bytes)
      } catch {
        if (!reported) {
          reported = true
          reportUnreadable?.(position)
        }
        continue
      }
      for (const item of rawFrames(evidence)) {
        if (pending.size === 0) break
        yield
        const allowed: string[] = []
        for (const id of pending) {
          const call = started.get(id)
          if (call === undefined || item.binding !== call.binding) continue
          if (position < call.position) continue
          if (position === call.position) {
            if (isStartFrame(item.frame, id)) passed.add(id)
            if (!passed.has(id)) continue
            if (isStartFrame(item.frame, id)) continue
          }
          allowed.push(id)
        }
        if (allowed.length === 0) continue
        const memory = freshToolMemory()
        for (const id of allowed) {
          const call = started.get(id)
          if (call !== undefined)
            seedOpenCall(memory, { id, turnId: call.turnId })
        }
        for (const event of eventsFrom(item.frame, memory)) {
          const id = event['toolCallId']
          if (typeof id !== 'string' || !pending.has(id)) continue
          const where = started.get(id)
          if (where === undefined) continue
          const exitCode = event['exitCode']
          splices.set(id, {
            status: String(event['status']),
            output: typeof event['output'] === 'string' ? event['output'] : '',
            ...(typeof exitCode === 'number' ? { exitCode } : {}),
            turnId: where.turnId
          })
          pending.delete(id)
        }
      }
    }
  }
  const cleared = new Set(already)
  const readRow = db.prepare('SELECT value FROM history WHERE position = ?')
  const writeRow = db.prepare('UPDATE history SET value = ? WHERE position = ?')
  if (splices.size > 0 || cleared.size > 0)
    markHistoryRepairChanged(db, 'grok-finished-tools')
  for (const [callId, end] of splices) {
    yield
    const where = started.get(callId)
    if (where === undefined) continue
    const original = readRow.get(where.position)?.['value'] as
      | Uint8Array
      | undefined
    if (original === undefined) continue
    const value = decodeSavedValue(original)
    const display = displayOf(value)
    if (display === undefined || !isFields(value)) continue
    const index = display.findIndex(
      item => toolEvent(item, 'tool.started')?.['toolCallId'] === callId
    )
    if (index < 0) continue
    const startedItem = display[index] as Fields
    const key = keyOfKind(startedItem['key'], 'tool.completed')
    if (key === undefined) continue
    const at = isFields(startedItem['event'])
      ? startedItem['event']['at']
      : undefined
    const item = {
      ...startedItem,
      key,
      event: {
        type: 'tool.completed',
        turnId: end.turnId,
        toolCallId: callId,
        itemId: callId,
        status: end.status,
        output: end.output,
        ...(end.exitCode === undefined ? {} : { exitCode: end.exitCode }),
        ...(at === undefined ? {} : { at })
      }
    }
    const batch = value['batch'] as Fields
    writeRow.run(
      encodeLike(original, {
        ...value,
        batch: { ...batch, display: display.toSpliced(index + 1, 0, item) }
      }),
      where.position
    )
    cleared.add(callId)
  }
  if (cleared.size === 0) return false
  db.exec('BEGIN IMMEDIATE')
  try {
    // The scan yielded to other work. Keep any summary updates from that
    // work, including tools opened or closed since we started.
    const latest = openToolHead(db)
    if (latest !== undefined)
      db.prepare('UPDATE history_head SET value = ? WHERE rowid = ?').run(
        encodeLike(latest.bytes, {
          ...latest.summary,
          openTools: new Set(
            [...latest.tools].filter(id => !cleared.has(String(id)))
          )
        }),
        latest.key
      )
    forgetSavedTools(db, cleared)
    // A splice adds a completion without removing any candidate positions.
    // Backfill the missing candidates on the next typed read. Older offsets
    // still select the same rows, so there's no need to delete the index.
    if (exists(db, 'history_type_mark'))
      db.exec('UPDATE history_type_mark SET position = 0')
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
  return true
}

const run = (db: DatabaseSync): void => {
  if (openGrokCalls(db) !== undefined)
    deferHistoryRepair(db, 'grok-finished-tools')
}

export const grokFinishedTools: StoreStep = {
  to: 11,
  from: [10],
  name: 'grok-finished-tools',
  run
}
