import { tryit, unique } from 'radash'
import { z } from 'zod'
import { type NamedModel, namedModelSchema } from '../events/model-name.js'
import {
  type LogEntry,
  type TurnStartedBy,
  toolStatusSchema,
  turnOutcomeSchema,
  turnStartedBySchema
} from '../events/schema.js'
import { TurnId, type TurnRef } from '../events/turn-id.js'
import { HyperFailure } from '../failure.js'
import { type ConversationItem, itemOf, type Request } from './items.js'
import { finishWork } from './work.js'

export type IndexedConversationItem = {
  item: ConversationItem
  position: number
  presentationPosition?: number
  reboundAt?: number
  turn: IndexedTurn | null
  late: boolean
  context?: string
  replaced?: readonly IndexedConversationItem[]
}

export type IndexedTool = {
  id: TurnRef
  started: string
  completed: string | null
}

/**
 * Who started a turn, and the message it answers. `startedBy` is `null`
 * when a message did, the way every turn starts through the session
 * manager; `you` is that message, once known. A vendor-started turn answers
 * no message sent through Hyper; its `you` is the message the harness
 * reports it took from elsewhere (`message.user` with `sentBy`), if any.
 */
type TurnStart =
  | { startedBy: null; you: string | null }
  | { startedBy: TurnStartedBy; you: string | null }

type TurnFields<Tools> = {
  /** The turn's display id, `T1`, `T2`, ... */
  id: TurnId
  /** The vendor's own id for the turn, when it gave one. */
  vendorTurnId: string | null
  /** The binding active when this turn began, when supplied to the builder. */
  bindingId: string | null
  started: string
  completed: string | null
  agent: string | null
  tools: Tools
  batchMessages?: readonly string[]
}

export type IndexedTurn = TurnFields<readonly IndexedTool[]> & TurnStart

type CompactedEntry = Extract<LogEntry, { type: 'session.compacted' }>

export type ActiveLogItem =
  | { kind: 'turn'; turn: IndexedTurn; position: number }
  | { kind: 'compaction'; compaction: CompactedEntry; position: number }

/** A turn while the builder still writes to it. */
type BuildingTurn = TurnFields<IndexedTool[]> &
  TurnStart & { startedPosition: number; completedPosition: number | null }

type ShownItem = {
  content: ConversationItem
  turn: BuildingTurn | null
  position: number
  context?: string
  batch?: boolean
  reboundAt?: number
  replaced?: ShownItem[]
}

const isLate = ({ batch, turn, position }: ShownItem): boolean =>
  batch !== true &&
  turn?.completedPosition != null &&
  position > turn.completedPosition

/**
 * A message as the builder tracks it for later entries: a later
 * `message.resolved` reads and changes only these fields.
 */
type MessageRef = {
  content: { id: string }
  turn: BuildingTurn | null
  position: number
  batch?: boolean
  reboundAt?: number
}

const startedATurn = (message: MessageRef): boolean =>
  message.turn?.you === message.content.id

/** A session's turns, and the entry ids each ref names. */
export type TurnIndexResult = {
  turns: readonly IndexedTurn[]
  items: readonly IndexedConversationItem[]
  reboundPositions: ReadonlySet<number>
  /** The entry ids `id` names, or `null` when the log has no such part. */
  resolve: (id: TurnRef) => readonly string[] | null
}

/** A turn begun before a checkpoint: only what a later entry reads of it. */
type TurnStub = Pick<
  BuildingTurn,
  | 'id'
  | 'vendorTurnId'
  | 'startedPosition'
  | 'completedPosition'
  | 'batchMessages'
> &
  TurnStart

const fromStub = (turn: BuildingTurn | TurnStub): BuildingTurn =>
  'tools' in turn
    ? turn
    : {
        ...turn,
        bindingId: null,
        started: '',
        completed: null,
        agent: null,
        tools: []
      }

/** A message a checkpoint carries: its id, and its turn by id. */
type CarriedMessage = {
  id: string
  turn: TurnId | null
  position: number
  batch?: true
}

/**
 * What a builder carries past a point in the log, as plain data: enough for
 * the entries after it to be attributed exactly as a whole build would. The
 * turns and items before it are not kept; only the turns the carried state
 * names (the active turn whole, the others without their tools), the
 * messages a later `message.resolved` can still change (by id: their
 * content is never shown again), and the requests a later decision can
 * name.
 */
export type TurnIndexCheckpoint = {
  readonly position: number
  readonly turnCount: number
  readonly bindingId: string | null
  /** The active turn whole; every other named turn as a stub. */
  readonly turns: readonly (BuildingTurn | TurnStub)[]
  readonly active: TurnId | null
  readonly vendorTurns: readonly (readonly [string, TurnId])[]
  readonly tools: readonly (readonly [string, TurnRef])[]
  readonly latest: CarriedMessage | null
  readonly messages: readonly (readonly [string, CarriedMessage])[]
  /** Batch messages already bound to a turn: a later resolution of one changes nothing. */
  readonly settledBatches: readonly string[]
  readonly requests: readonly (readonly [string, Request])[]
  /** Set when older turns or messages than the ones here were left out. */
  readonly trimmed?: { readonly turns: boolean; readonly messages: boolean }
}

/**
 * Takes a log one entry at a time; `finish` returns the index so far.
 * `checkpoint` is what a builder restored from it needs to go on: such a
 * builder's `finish` holds the turns and items from that point on. A turn
 * begun before that point is partial there: `resolve` names only its
 * entries from the point on, and an item that belongs to it points at a
 * stub without its tools. It serves ranges that start at or after the
 * point. A compaction after the point that also cuts items before it is
 * placed after the items it follows here, not where the whole build splices
 * it, so a bounded read must start before such a cut.
 */
export type TurnIndexBuilder = {
  push: (entry: LogEntry) => void
  pushInSteps: (entry: LogEntry) => Generator<void, void> | undefined
  finishInSteps: () => Generator<void, TurnIndexResult>
  finish: () => TurnIndexResult
  checkpoint: () => TurnIndexCheckpoint
  /** Whether an entry may name a turn or message its checkpoint left out. */
  reachesTrimmed: () => boolean
  /** Where a message or item this builder holds was logged, if it holds it. */
  positionOf: (id: string) => number | undefined
  /** The messages it tracks, carried ones included: their turn, position and rebinding. */
  messageRefs: () => readonly {
    turn: TurnId | null
    position: number
    reboundAt?: number
  }[]
  /**
   * User messages bound to a turn: the entry id, the `messageId` when the
   * entry has one, and the turn. Carried turns included.
   */
  boundUserMessages: () => readonly {
    id: string
    messageId?: string
    turn: TurnId
  }[]
}

/** What a caller learns while entries are fed. */
export type TurnIndexObserver = {
  /** A compaction or restore at `at` removed items at these positions. */
  cut?: (at: number, positions: readonly number[]) => void
  forkTurn?: (
    turn: Pick<IndexedTurn, 'id' | 'vendorTurnId' | 'bindingId' | 'completed'>
  ) => void
}

const positionsOf = (item: {
  position: number
  replaced?: readonly { position: number; replaced?: unknown }[] | undefined
}): number[] => [
  item.position,
  ...((item.replaced ?? []) as (typeof item)[]).flatMap(positionsOf)
]

/**
 * Builds the turn index one entry at a time. Display ids come only from
 * append order; no counter is stored.
 */
const builder = (
  initialBindingId: string | null = null,
  from?: TurnIndexCheckpoint,
  observe?: TurnIndexObserver
): TurnIndexBuilder => {
  const carried = from === undefined ? undefined : structuredClone(from)
  const named = new Map<TurnId, BuildingTurn>(
    (carried?.turns ?? []).map(turn => [turn.id, fromStub(turn)])
  )
  const turnNamed = (id: TurnId | null): BuildingTurn | null =>
    id === null ? null : (named.get(id) ?? null)
  const carry = (message: CarriedMessage): MessageRef => ({
    content: { id: message.id },
    turn: turnNamed(message.turn),
    position: message.position,
    ...(message.batch ? { batch: true } : {})
  })
  /** Turns started before the checkpoint this builder was restored from. */
  const turnBase = carried?.turnCount ?? 0
  const turns: BuildingTurn[] = []
  const shown: ShownItem[] = []
  const requests = new Map<string, Request>(carried?.requests ?? [])
  const vendorTurns = new Map<string, BuildingTurn>()
  for (const [vendorId, id] of carried?.vendorTurns ?? []) {
    const turn = turnNamed(id)
    if (turn !== null) vendorTurns.set(vendorId, turn)
  }
  const trimmed = { turns: false, messages: false, ...carried?.trimmed }
  let reached = false
  const reboundPositions = new Set<number>()
  let position = carried?.position ?? 0
  const forgetVendorTurns = () => {
    vendorTurns.clear()
    trimmed.turns = false
  }
  const byId = new Map<TurnRef, string[]>()
  const messages = new Map<string, MessageRef>(
    (carried?.messages ?? []).map(([id, message]) => [id, carry(message)])
  )
  /** Batch messages already bound to a turn before the checkpoint, by messageId. */
  const settledBatches = new Set<string>(carried?.settledBatches ?? [])
  // The waiting message is the same object as its entry in `messages`.
  const carriedLatest = carried?.latest
  let latest: MessageRef | null =
    carriedLatest == null
      ? null
      : ([...messages.values()].find(
          message => message.content.id === carriedLatest.id
        ) ?? carry(carriedLatest))
  const state: { active: BuildingTurn | null; bindingId: string | null } = {
    active: turnNamed(carried?.active ?? null),
    bindingId: carried === undefined ? initialBindingId : carried.bindingId
  }
  if (state.active !== null) byId.set(state.active.id, [])
  const cut = function* (
    eventIds: readonly string[],
    turnIds: readonly TurnId[],
    cooperative: boolean
  ): Generator<void, { first: number; removed: ShownItem[] }> {
    const ids = new Set<string>()
    for (const id of eventIds) {
      ids.add(id)
      if (cooperative) yield
    }
    const turns = new Set<TurnId>()
    for (const id of turnIds) {
      turns.add(id)
      if (cooperative) yield
    }
    let first = -1
    let kept = 0
    const removed: ShownItem[] = []
    for (const item of shown) {
      const remove =
        ids.has(item.content.id) ||
        (item.turn !== null && !isLate(item) && turns.has(item.turn.id)) ||
        (item.content.kind === 'compaction' &&
          item.content.collapsedTurnIds.some(id => turns.has(id)))
      if (remove) {
        if (first < 0) first = kept
        removed.push(item)
      } else shown[kept++] = item
      if (cooperative) yield
    }
    shown.length = kept
    return { first, removed }
  }
  const tools = new Map<string, IndexedTool>()
  // Tools stay in the map after their turn completes, until the next turn
  // starts. That turn is saved whole so a resume can find them.
  let toolsOwner: BuildingTurn | null = null
  for (const [callId, id] of carried?.tools ?? []) {
    let found: IndexedTool | undefined
    for (const turn of named.values()) {
      if (!('tools' in turn)) continue
      const tool = turn.tools.find(item => item.id === id)
      if (tool !== undefined) {
        found = tool
        toolsOwner = turn
        break
      }
    }
    if (found !== undefined) tools.set(callId, found)
  }
  const bindBatchMessage = (message: MessageRef, turn: BuildingTurn): void => {
    message.turn = turn
    turn.batchMessages = [...(turn.batchMessages ?? []), message.content.id]
    byId.get(turn.id)?.push(message.content.id)
    if (turn.startedBy === null && turn.batchMessages.length === 1) {
      turn.you = message.content.id
      byId.set(TurnId.you(turn.id), [message.content.id])
    }
  }
  const accept = (
    entry: LogEntry,
    cooperative: boolean
  ): Generator<void, void> | undefined => {
    const at = position++
    if (entry.type === 'question')
      requests.set(`question/${entry.questionId}`, { id: entry.id })
    if (entry.type === 'approval.requested')
      requests.set(`approval/${entry.approvalId}`, { id: entry.id })
    if (
      entry.type === 'command' &&
      entry.command === 'approve' &&
      entry.state === 'intent'
    ) {
      const request = requests.get(`approval/${entry.approvalId}`)
      if (request !== undefined) {
        if (entry.response === undefined) delete request.response
        else request.response = entry.response
      }
    }
    const content = itemOf(entry, requests)
    if (
      trimmed.turns &&
      entry.turnId != null &&
      entry.type !== 'turn.started' &&
      !vendorTurns.has(entry.turnId) &&
      (content !== undefined ||
        state.active?.vendorTurnId === null ||
        (entry.type === 'notice' && entry.kind === 'turn-summary'))
    )
      reached = true
    if (
      trimmed.messages &&
      entry.type === 'message.resolved' &&
      entry.outcome === 'delivered' &&
      !messages.has(entry.messageId)
    )
      reached = true
    const batch = entry.type === 'message.user' && entry.batchId !== undefined
    const turn = batch
      ? entry.turnId === undefined
        ? null
        : (vendorTurns.get(entry.turnId) ?? null)
      : entry.type === 'session.compacted'
        ? null
        : entry.turnId == null
          ? state.active
          : (vendorTurns.get(entry.turnId) ??
            (state.active?.vendorTurnId === null ? state.active : null))
    const current =
      content === undefined
        ? null
        : {
            content,
            turn,
            position: at,
            batch,
            ...(entry.type === 'session.compacted'
              ? { context: entry.composedText }
              : {})
          }
    if (
      entry.type === 'session.compacted' ||
      entry.type === 'session.restored'
    ) {
      const change = entry
      const apply = function* (): Generator<void, void> {
        if (change.type === 'session.compacted' && current !== null) {
          const { first, removed } = yield* cut(
            change.collapsedEventIds,
            change.collapsedTurnIds,
            cooperative
          )
          observe?.cut?.(at, removed.flatMap(positionsOf))
          shown.splice(first < 0 ? shown.length : first, 0, {
            ...current,
            replaced: removed
          })
        } else if (change.type === 'session.restored') {
          if (current !== null) shown.push(current)
          const { removed } = yield* cut(
            change.discardedEventIds,
            change.discardedTurnIds,
            cooperative
          )
          observe?.cut?.(at, removed.flatMap(positionsOf))
        }
        forgetVendorTurns()
        state.bindingId = change.toBindingId
      }
      const work = apply()
      if (cooperative) return work
      finishWork(work)
      return
    }
    if (current !== null) shown.push(current)
    if (entry.type === 'session.forked') {
      forgetVendorTurns()
      state.bindingId = entry.sessionId
      return
    }
    if (entry.type === 'session.switched') {
      forgetVendorTurns()
      state.bindingId = entry.to.bindingId
      return
    }
    if (entry.type === 'session.rebound') {
      forgetVendorTurns()
      state.bindingId = entry.toBindingId
      return
    }
    if (entry.type === 'message.user' && current !== null) {
      if (entry.messageId !== undefined) messages.set(entry.messageId, current)
      if (batch) {
        if (turn !== null) bindBatchMessage(current, turn)
        return
      }
      if (entry.sentBy !== undefined) {
        // A message the harness took from elsewhere answers the vendor turn
        // it arrived in. It never waits for a later turn.
        const active = state.active
        if (
          active !== null &&
          active.startedBy !== null &&
          active.you === null &&
          entry.turnId === active.vendorTurnId
        ) {
          active.you = current.content.id
          current.turn = active
          byId.set(TurnId.you(active.id), [current.content.id])
        }
      } else if (
        !entry.steer ||
        state.active === null ||
        (entry.turnId !== undefined &&
          entry.turnId !== state.active.vendorTurnId)
      )
        latest = current
    }
    if (entry.type === 'message.resolved' && entry.outcome === 'delivered') {
      const message = messages.get(entry.messageId)
      if (message?.batch || settledBatches.has(entry.messageId)) {
        const confirmed =
          entry.turnId === undefined ? undefined : vendorTurns.get(entry.turnId)
        if (message?.turn === null && confirmed !== undefined) {
          bindBatchMessage(message, confirmed)
          message.reboundAt = at
          reboundPositions.add(at)
        }
        return
      }
    }
    if (
      state.active === null &&
      entry.type === 'message.resolved' &&
      entry.outcome === 'delivered'
    ) {
      const message = messages.get(entry.messageId)
      if (message !== undefined && !startedATurn(message))
        latest = message.turn === null ? message : (latest ?? message)
    }
    if (entry.type === 'turn.started') {
      const id = TurnId.nth(turnBase + turns.length + 1)
      // A turn the vendor started has no message: one still waiting
      // belongs to the next turn a message starts.
      const start: TurnStart =
        entry.startedBy === undefined
          ? { startedBy: null, you: latest?.content.id ?? null }
          : { startedBy: entry.startedBy, you: null }
      const startedTurn: BuildingTurn = {
        id,
        vendorTurnId: entry.turnId ?? null,
        bindingId: state.bindingId,
        started: entry.id,
        startedPosition: at,
        completed: null,
        completedPosition: null,
        ...start,
        agent: null,
        tools: []
      }
      if (start.you !== null && latest !== null) latest.turn = startedTurn
      if (entry.turnId !== undefined) vendorTurns.set(entry.turnId, startedTurn)
      state.active = startedTurn
      turns.push(startedTurn)
      observe?.forkTurn?.(startedTurn)
      byId.set(id, [entry.id])
      if (start.you !== null) byId.set(TurnId.you(id), [start.you])
      tools.clear()
      toolsOwner = null
      if (start.startedBy === null) latest = null
      return
    }
    const active = state.active
    if (active === null) return
    // Some protocols announce a turn before they attach their own id.  The
    // first tagged entry still belongs to that turn; learn its id rather than
    // dropping the rest of the turn from the derived index.
    if (active.vendorTurnId === null && entry.turnId != null) {
      active.vendorTurnId = entry.turnId
      vendorTurns.set(entry.turnId, active)
    }
    if (
      entry.type === 'turn.completed' &&
      (entry.turnId === undefined || entry.turnId === active.vendorTurnId)
    ) {
      active.completed = entry.id
      active.completedPosition = at
      observe?.forkTurn?.(active)
      byId.get(active.id)?.push(entry.id)
      state.active = null
      return
    }
    if (entry.turnId !== undefined && entry.turnId !== active.vendorTurnId)
      return
    // A provider is allowed to omit a turn id from individual entries.  Once
    // they are known to belong to the active turn, they are still part of its
    // whole-turn reference.
    byId.get(active.id)?.push(entry.id)
    if (entry.type === 'text.completed' && entry.helperId === undefined) {
      active.agent = entry.id
      byId.set(TurnId.agent(active.id), [entry.id])
    }
    if (entry.type === 'tool.started') {
      const tool: IndexedTool = {
        id: TurnId.tool(active.id, active.tools.length + 1),
        started: entry.id,
        completed: null
      }
      active.tools.push(tool)
      tools.set(entry.toolCallId, tool)
      toolsOwner = active
      byId.set(tool.id, [entry.id])
    }
    if (entry.type === 'tool.completed') {
      const tool = tools.get(entry.toolCallId)
      if (tool !== undefined) {
        tool.completed = entry.id
        byId.set(tool.id, [tool.started, entry.id])
      }
    }
    if (entry.type === 'message.resolved' && entry.outcome === 'delivered') {
      const message = messages.get(entry.messageId)
      // A message delivered during a vendor-started turn is not its own.
      if (
        message !== undefined &&
        !startedATurn(message) &&
        active.startedBy === null &&
        active.you === null
      ) {
        active.you = message.content.id
        message.turn = active
        byId.set(TurnId.you(active.id), [message.content.id])
      }
    }
    return undefined
  }
  const indexedFields = (shown: ShownItem) => ({
    item: { ...shown.content, turnId: shown.turn?.id ?? null },
    turn: shown.turn,
    position: shown.position,
    ...(shown.reboundAt === undefined ? {} : { reboundAt: shown.reboundAt }),
    ...(shown.batch && shown.turn !== null
      ? { presentationPosition: shown.turn.startedPosition }
      : {}),
    late: isLate(shown),
    ...(shown.context === undefined ? {} : { context: shown.context })
  })
  const indexed = (shown: ShownItem): IndexedConversationItem => ({
    ...indexedFields(shown),
    ...(shown.replaced === undefined
      ? {}
      : { replaced: shown.replaced.map(indexed) })
  })
  const indexedInSteps = function* (
    shown: ShownItem
  ): Generator<void, IndexedConversationItem> {
    yield
    const item = indexedFields(shown)
    if (shown.replaced === undefined) return item
    const replaced: IndexedConversationItem[] = []
    for (const child of shown.replaced)
      replaced.push(yield* indexedInSteps(child))
    return { ...item, replaced }
  }
  const positionOf = (id: string): number | undefined => {
    for (const message of messages.values())
      if (message.content.id === id) return message.position
    if (latest?.content.id === id) return latest.position
    return shown.find(item => item.content.id === id)?.position
  }
  const result = (items: IndexedConversationItem[]): TurnIndexResult => ({
    turns,
    items,
    reboundPositions,
    resolve: (id: TurnRef) => byId.get(id) ?? null
  })
  const finish = (): TurnIndexResult => result(shown.map(indexed))
  const finishInSteps = function* (): Generator<void, TurnIndexResult> {
    const items: IndexedConversationItem[] = []
    for (const item of shown) items.push(yield* indexedInSteps(item))
    return result(items)
  }
  const stubOf = (turn: BuildingTurn): TurnStub => ({
    id: turn.id,
    vendorTurnId: turn.vendorTurnId,
    startedPosition: turn.startedPosition,
    completedPosition: turn.completedPosition,
    ...(turn.batchMessages === undefined
      ? {}
      : { batchMessages: turn.batchMessages }),
    ...(turn.startedBy === null
      ? { startedBy: null, you: turn.you }
      : { startedBy: turn.startedBy, you: turn.you })
  })
  const checkpoint = (): TurnIndexCheckpoint => {
    const referenced = new Map<TurnId, BuildingTurn>()
    const ref = (turn: BuildingTurn | null): TurnId | null => {
      if (turn !== null) referenced.set(turn.id, turn)
      return turn?.id ?? null
    }
    const item = (message: MessageRef): CarriedMessage => ({
      id: message.content.id,
      turn: ref(message.turn),
      position: message.position,
      ...(message.batch ? { batch: true as const } : {})
    })
    const active = ref(state.active)
    if (toolsOwner !== null) referenced.set(toolsOwner.id, toolsOwner)
    const vendor = [...vendorTurns].map(
      ([vendorId, turn]) => [vendorId, ref(turn) as TurnId] as const
    )
    // A batch message waits for its turn. Any other waits for the turn it
    // starts, or started one a later batch can still take `you` from.
    const reachable = new Set<BuildingTurn | null>([
      state.active,
      ...vendorTurns.values()
    ])
    const open = [...messages].filter(([, message]) =>
      message.batch
        ? message.turn === null
        : !startedATurn(message) || reachable.has(message.turn)
    )
    const carriedMessages = open.map(
      ([id, message]) => [id, item(message)] as const
    )
    const carriedLatest = latest === null ? null : item(latest)
    return structuredClone({
      position,
      turnCount: turnBase + turns.length,
      bindingId: state.bindingId,
      turns: [...referenced.values()].map(turn =>
        turn === state.active || turn === toolsOwner ? turn : stubOf(turn)
      ),
      active,
      vendorTurns: vendor,
      tools: [...tools].map(([callId, tool]) => [callId, tool.id] as const),
      latest: carriedLatest,
      messages: carriedMessages,
      // A set: saved sorted, so the same state gives the same checkpoint.
      settledBatches: [
        ...new Set([
          ...settledBatches,
          ...[...messages]
            .filter(([, message]) => message.batch && message.turn !== null)
            .map(([id]) => id)
        ])
      ].sort(),
      requests: [...requests]
    })
  }
  const messageRefs = () =>
    [
      ...new Set([...messages.values(), ...(latest === null ? [] : [latest])])
    ].map(message => ({
      turn: message.turn?.id ?? null,
      position: message.position,
      ...(message.reboundAt === undefined
        ? {}
        : { reboundAt: message.reboundAt })
    }))
  const boundUserMessages = () => {
    const messageIdOf = new Map<string, string>()
    for (const [messageId, message] of messages)
      messageIdOf.set(message.content.id, messageId)
    const bound = new Map<string, { messageId?: string; turn: TurnId }>()
    const consider = (id: string | null, turn: TurnId) => {
      if (id === null) return
      const messageId = messageIdOf.get(id)
      bound.set(id, {
        turn,
        ...(messageId === undefined ? {} : { messageId })
      })
    }
    // Carried turns first, then turns begun in this pass, so a rebind wins.
    for (const turn of [...named.values(), ...turns]) {
      consider(turn.you, turn.id)
      for (const id of turn.batchMessages ?? []) consider(id, turn.id)
    }
    return [...bound].map(([id, value]) => ({ id, ...value }))
  }
  return {
    push: entry => {
      accept(entry, false)
    },
    pushInSteps: entry => accept(entry, true),
    finish,
    finishInSteps,
    checkpoint,
    reachesTrimmed: () => reached,
    positionOf,
    messageRefs,
    boundUserMessages
  }
}

const build = (
  entries: readonly LogEntry[],
  initialBindingId: string | null = null
): TurnIndexResult => {
  const index = builder(initialBindingId)
  for (const entry of entries) index.push(entry)
  return index.finish()
}

const activeItemsInSteps = function* (
  entries: readonly LogEntry[],
  index: TurnIndexResult,
  cooperative = true
): Generator<void, ActiveLogItem[]> {
  const turnByStartedId = new Map<string, IndexedTurn>()
  for (const turn of index.turns) {
    turnByStartedId.set(turn.started, turn)
    if (cooperative) yield
  }
  const items: ActiveLogItem[] = []
  for (const [position, entry] of entries.entries()) {
    if (cooperative) yield
    if (entry.type === 'turn.started') {
      const turn = turnByStartedId.get(entry.id)
      if (turn !== undefined) items.push({ kind: 'turn', turn, position })
      continue
    }
    if (entry.type !== 'session.compacted' && entry.type !== 'session.restored')
      continue
    const compacted = entry.type === 'session.compacted'
    const turns = new Set<TurnId>()
    for (const id of compacted
      ? entry.collapsedTurnIds
      : entry.discardedTurnIds) {
      turns.add(id)
      if (cooperative) yield
    }
    const events = new Set<string>()
    for (const id of compacted
      ? entry.collapsedEventIds
      : entry.discardedEventIds) {
      events.add(id)
      if (cooperative) yield
    }
    let kept = 0
    let first = -1
    for (const item of items) {
      if (cooperative) yield
      if (
        item.kind === 'turn'
          ? turns.has(item.turn.id) || events.has(item.turn.started)
          : events.has(item.compaction.id) ||
            item.compaction.collapsedTurnIds.some(id => turns.has(id))
      ) {
        if (first < 0) first = kept
      } else items[kept++] = item
    }
    items.length = kept
    if (compacted && first >= 0)
      items.splice(first, 0, {
        kind: 'compaction',
        compaction: entry,
        position
      })
  }
  return items
}

const activeItems = (
  entries: readonly LogEntry[],
  options?: { initialBindingId?: string | null; index?: TurnIndexResult }
): ActiveLogItem[] =>
  finishWork(
    activeItemsInSteps(
      entries,
      options?.index ?? build(entries, options?.initialBindingId ?? null),
      false
    )
  )

/** Active items saved after a handoff cursor, in conversation order. */
const selectInSteps = function* (
  entries: readonly LogEntry[],
  index: TurnIndexResult,
  seenThrough: string | null,
  /** Where `entries` begin in the log. */
  offset = 0
): Generator<void, readonly IndexedConversationItem[]> {
  if (seenThrough === null) return index.items
  // The first entry with that id: a log can repeat one.
  let position = -1
  for (const [at, entry] of entries.entries()) {
    if (entry.id === seenThrough) {
      position = offset + at
      break
    }
    yield
  }
  if (position < 0)
    throw new HyperFailure(
      'invalid-request',
      'The delta cursor is not in this session log.'
    )
  const items: IndexedConversationItem[] = []
  for (const item of index.items) {
    if (item.position > position) items.push(item)
    yield
  }
  return items
}

const filePathsSchema = z.object({ paths: z.array(z.string()) })

/**
 * The files one tool touched, sorted: the paths a file change named in
 * its input, and the changes its completion reported.
 */
const toolFiles = (
  started: LogEntry | undefined,
  completed: LogEntry | undefined
): string[] => {
  // A tool's display input need not be JSON: a parse failure names no paths.
  const [, input] =
    started?.type === 'tool.started' && started.kind === 'file-change'
      ? tryit((text: string): unknown => JSON.parse(text))(started.input)
      : [undefined, undefined]
  const named = filePathsSchema.safeParse(input).data?.paths ?? []
  const changed =
    completed?.type === 'tool.completed'
      ? (completed.changes ?? []).map(change => change.path)
      : []
  return unique([...named, ...changed]).sort()
}

const turnPartSchema = z.object({ id: TurnId.refSchema, text: z.string() })

const conversationTurnBaseSchema = z.object({
  id: TurnId.schema,
  agent: turnPartSchema.nullable(),
  tools: z.array(
    z.object({
      id: TurnId.refSchema,
      name: z.string(),
      status: z.enum(['running', ...toolStatusSchema.options]),
      exitCode: z.number().optional(),
      files: z.array(z.string())
    })
  ),
  outcome: turnOutcomeSchema.nullable(),
  model: namedModelSchema.nullable(),
  attachments: z.array(z.string())
})

/**
 * A turn the vendor started on its own carries `startedBy`; its `you` is a
 * message the harness took from elsewhere, or null. A turn a message
 * started, and a compaction, carry no `startedBy` at all.
 */
const conversationTurnSchema = z.union([
  conversationTurnBaseSchema.extend({
    startedBy: turnStartedBySchema,
    you: turnPartSchema.nullable()
  }),
  conversationTurnBaseSchema.extend({
    startedBy: z.never().exactOptional(),
    you: turnPartSchema.nullable()
  })
])

/** One turn as a reader sees it: what was asked, answered and done. */
export type ConversationTurn = z.infer<typeof conversationTurnSchema>

/** How `read` names a model; `current` stands in when the log names none. */
export type TurnModelNames = {
  name: (provider: string, model: string) => NamedModel
  current: { provider: string; model: string }
  /** The model in effect where `entries` begin, when they begin past the log's start. */
  initial?: NamedModel | undefined
}

/**
 * The turns from `fromTurn` through `toTurn` (each end open when absent),
 * read from a whole log. Fails when a named turn is not in it.
 */
const read = (
  entries: readonly LogEntry[],
  range: { fromTurn?: TurnId | undefined; toTurn?: TurnId | undefined },
  names: TurnModelNames,
  index?: TurnIndexResult
): ConversationTurn[] => {
  const items = activeItems(
    entries,
    index === undefined ? undefined : { index }
  )
  const itemTurnId = (item: ActiveLogItem): TurnId =>
    item.kind === 'compaction'
      ? item.compaction.collapsedTurns.from
      : item.turn.id
  const first =
    range.fromTurn === undefined
      ? 0
      : items.findIndex(item => itemTurnId(item) === range.fromTurn)
  const last =
    range.toTurn === undefined
      ? items.length - 1
      : items.findIndex(item => itemTurnId(item) === range.toTurn)
  if (first < 0 || (range.toTurn !== undefined && last < 0))
    throw new HyperFailure(
      'invalid-request',
      'The requested turn is outside this conversation.'
    )
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const positions = new Map(entries.map((entry, index) => [entry.id, index]))
  // Where the model was chosen, in log order, so each turn finds its choice
  // without rescanning the log before it.
  const choices: number[] = []
  for (const [index, entry] of entries.entries())
    if (entry.type === 'session.started' || entry.type === 'session.switched')
      choices.push(index)
  const selectionAt = (position: number): LogEntry | undefined => {
    let low = 0
    let high = choices.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if ((choices[mid] ?? Infinity) <= position) low = mid + 1
      else high = mid
    }
    return low === 0 ? undefined : entries[choices[low - 1] ?? -1]
  }
  return items.slice(first, last + 1).map((item): ConversationTurn => {
    if (item.kind === 'compaction') {
      const { compaction } = item
      const selection = selectionAt(item.position)
      const model =
        selection?.type === 'session.started'
          ? (selection.modelName ??
            names.name(selection.provider, selection.model))
          : selection?.type === 'session.switched'
            ? names.name(selection.to.provider, selection.to.model)
            : (names.initial ??
              names.name(names.current.provider, names.current.model))
      return {
        id: compaction.collapsedTurns.from,
        you: null,
        agent: {
          id: TurnId.agent(compaction.collapsedTurns.from),
          text: compaction.composedText
        },
        tools: [],
        outcome: 'completed' as const,
        model,
        attachments: []
      }
    }
    const { turn } = item
    const start = positions.get(turn.started) ?? 0
    const end =
      turn.completed === null
        ? entries.length - 1
        : (positions.get(turn.completed) ?? start)
    const you = turn.you === null ? undefined : byId.get(turn.you)
    const agent = turn.agent === null ? undefined : byId.get(turn.agent)
    const completion =
      turn.completed === null ? undefined : byId.get(turn.completed)
    let usage: LogEntry | undefined
    for (let index = end; index >= start && usage === undefined; index--)
      if (entries[index]?.type === 'usage') usage = entries[index]
    const selection = selectionAt(start)
    const model =
      usage?.type === 'usage' && usage.modelName !== undefined
        ? usage.modelName
        : selection?.type === 'session.started'
          ? (selection.modelName ??
            names.name(selection.provider, selection.model))
          : selection?.type === 'session.switched'
            ? names.name(selection.to.provider, selection.to.model)
            : (names.initial ??
              names.name(names.current.provider, names.current.model))
    const tools = turn.tools.map(tool => {
      const started = byId.get(tool.started)
      const ended =
        tool.completed === null ? undefined : byId.get(tool.completed)
      return {
        id: tool.id,
        name: started?.type === 'tool.started' ? started.name : '',
        status:
          ended?.type === 'tool.completed'
            ? ended.status
            : ('running' as const),
        ...(ended?.type === 'tool.completed' &&
        ended.status !== 'stopped' &&
        ended.exitCode !== undefined
          ? { exitCode: ended.exitCode }
          : {}),
        files: toolFiles(started, ended)
      }
    })
    const shared = {
      id: turn.id,
      agent:
        agent?.type === 'text.completed'
          ? { id: TurnId.agent(turn.id), text: agent.text }
          : null,
      tools,
      outcome:
        completion?.type === 'turn.completed' ? completion.outcome : null,
      model
    }
    const asked = {
      you:
        you?.type === 'message.user'
          ? { id: TurnId.you(turn.id), text: you.text }
          : null,
      attachments:
        you?.type === 'message.user'
          ? (you.images ?? []).flatMap(image =>
              image.path === undefined ? [] : [image.path]
            )
          : []
    }
    if (turn.startedBy !== null)
      return { ...shared, startedBy: turn.startedBy, ...asked }
    return { ...shared, ...asked }
  })
}

type TurnIndexMembers = {
  builder: (
    initialBindingId?: string | null,
    from?: TurnIndexCheckpoint,
    observe?: TurnIndexObserver
  ) => TurnIndexBuilder
  build: (
    entries: readonly LogEntry[],
    initialBindingId?: string | null
  ) => TurnIndexResult
  selectInSteps: typeof selectInSteps
  activeItems: typeof activeItems
  activeItemsInSteps: typeof activeItemsInSteps
  toolFiles: typeof toolFiles
  read: typeof read
  conversationTurnSchema: typeof conversationTurnSchema
}

/**
 * A session's turns, read from its log: each turn's display id, the
 * entries that make it up, and its parts (`T2.you`, `T2.agent`,
 * `T2.tool.1`). `build` reads a whole log; `builder` takes entries as a
 * stream does; `read` returns the turns as a reader sees them.
 */
export const TurnIndex: TurnIndexMembers = {
  builder,
  build,
  selectInSteps,
  activeItems,
  activeItemsInSteps,
  toolFiles,
  read,
  conversationTurnSchema
}
