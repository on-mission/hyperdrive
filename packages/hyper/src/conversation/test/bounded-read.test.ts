import { expect, test, vi } from 'vitest'
import { type LogEntry, logEntrySchema } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import type { SourceKey } from '../../keeper/record.js'
import { projectHistoryInPages } from '../history.js'
import { readConversation } from '../index.js'
import { planSummary, summarizeRange } from '../summarize.js'
import {
  extendTurnIndex,
  readTurnWindow,
  TURN_INDEX_CHECKPOINT_EVERY,
  turnIndexSpacing,
  turnOfMessage
} from '../turn-index-cache.js'
import { type ConversationPart, readTurns, turnsFromEntries } from '../turns.js'
import { entry, turns } from './history-fixture.js'
import { fakeHost, name, sessionId } from './turn-index-fake-host.js'
import { generated } from './turn-index-generator.js'

const collect = async (parts: AsyncIterable<ConversationPart>) => {
  const all: ConversationPart[] = []
  for await (const part of parts) all.push(part)
  return all
}

/** The whole read, with a host that has no turn index. */
const wholeRead = (
  host: ReturnType<typeof fakeHost>['host'],
  range: { fromTurn?: TurnId; toTurn?: TurnId; original?: true }
) => {
  const {
    readTurnIndexRow: _read,
    saveTurnIndex: _save,
    ...withoutIndex
  } = host as typeof host & {
    readTurnIndexRow?: unknown
    saveTurnIndex?: unknown
  }
  return collect(
    readTurns(withoutIndex as typeof host, { sessionId, ...range }, name)
  )
}

/** A bounded read as readTurns makes it, with a small checkpoint spacing. */
const boundedRead = async (
  host: ReturnType<typeof fakeHost>['host'],
  range: { fromTurn?: TurnId; toTurn?: TurnId; original?: true }
) => {
  const part = await readTurnWindow(host, sessionId, range, { name, every: 40 })
  if (part === undefined) return undefined
  return [
    ...turnsFromEntries(
      part.entries,
      part.initialBindingId,
      part.definition,
      { sessionId, ...range },
      name,
      false,
      undefined,
      {
        offset: part.offset,
        index: part.index,
        facts: part.facts,
        visibleOutside: part.visibleOutside
      }
    )
  ]
}

/** Visible order: a turn by its id, a summary by its first replaced turn. */
const visibleIds = (parts: readonly ConversationPart[]): TurnId[] =>
  parts.flatMap(part =>
    part.kind === 'turn'
      ? [part.id as TurnId]
      : part.kind === 'summary' && part.replaces[0] !== undefined
        ? [part.replaces[0] as TurnId]
        : []
  )

const seeds = Array.from(
  { length: Number(process.env['SEEDS'] ?? 12) },
  (_, seed) => seed + 1
)

test.each(
  seeds
)('a bounded turn read gives what the whole read gives, for every range (seed %i)', async seed => {
  const log = generated(seed, 400)
  const { host } = fakeHost(log)
  const ids = visibleIds(await wholeRead(host, {}))
  let bounded = 0
  let random = seed
  const pairs: [number, number][] = []
  for (let i = 0; i < ids.length; i++)
    for (let j = i; j < ids.length; j++) pairs.push([i, j])
  // Every pair on small logs; a seeded sample of 120 otherwise.
  const chosen =
    pairs.length <= 400
      ? pairs
      : Array.from({ length: 120 }, () => {
          random = (random * 1103515245 + 12345) % 2147483648
          return pairs[random % pairs.length]!
        })
  for (const [i, j] of chosen) {
    const range = { fromTurn: ids[i]!, toTurn: ids[j]! }
    // A summary can be listed yet not be a range end: both reads refuse it.
    const outcome = async <T>(read: () => Promise<T>) =>
      read().then(
        value => ({ value }),
        (error: Error) => ({ error: error.message })
      )
    const part = await outcome(() => boundedRead(host, range))
    if ('value' in part && part.value === undefined) continue
    bounded++
    expect(part).toEqual(await outcome(() => wholeRead(host, range)))
  }
  // Most ranges are read bounded, not handed to the whole read.
  expect(bounded).toBeGreaterThan(chosen.length / 2)
})

test.each(
  seeds.slice(0, 4)
)('original ranges match the whole read with a warm turn index (seed %i)', async seed => {
  const { host } = fakeHost(generated(seed, 400))
  const ids = visibleIds(await wholeRead(host, { original: true }))
  await extendTurnIndex(host, sessionId, { name, every: 40 })
  for (const [index, fromTurn] of ids.entries()) {
    const range = {
      original: true as const,
      fromTurn,
      toTurn: ids[Math.min(index + 2, ids.length - 1)]!
    }
    expect(await boundedRead(host, range)).toEqual(await wholeRead(host, range))
    expect(
      await collect(readTurns(host, { sessionId, ...range }, name))
    ).toEqual(await wholeRead(host, range))
  }
})

test('a warm original turn range starts from a checkpoint', async () => {
  const { host } = fakeHost(
    turns(Array.from({ length: 100 }, (_, i) => `turn ${i}`))
  )
  await extendTurnIndex(host, sessionId, { name, every: 20 })
  const pages = vi.spyOn(host, 'historyPages')
  const range = {
    original: true as const,
    fromTurn: TurnId.nth(90),
    toTurn: TurnId.nth(90)
  }
  const actual = await collect(readTurns(host, { sessionId, ...range }, name))
  expect(pages.mock.calls).toHaveLength(1)
  expect(pages.mock.calls[0]?.[1]?.after?.entry).toBeGreaterThan(0)
  pages.mockRestore()
  expect(actual).toEqual(await wholeRead(host, range))
})

test('readTurns reads a turn range from the turn index', async () => {
  const log = generated(5, 400)
  const { host } = fakeHost(log)
  const ids = visibleIds(await wholeRead(host, {}))
  const range = { fromTurn: ids[3]!, toTurn: ids[6]! }
  expect(await collect(readTurns(host, { sessionId, ...range }, name))).toEqual(
    await wholeRead(host, range)
  )
})

test('a bounded read is the whole read with its index behind the log, or dropped', async () => {
  const log = generated(9, 400)
  const session = fakeHost(log)
  const ids = visibleIds(await wholeRead(session.host, {}))
  const range = { fromTurn: ids[8]!, toTurn: ids[11]! }
  const expected = await wholeRead(session.host, range)
  // An index built on part of the log, read after the rest arrived.
  session.state.through = Math.floor(log.length / 3)
  await readTurnWindow(session.host, sessionId, {}, { name, every: 40 })
  session.state.through = log.length
  expect(await boundedRead(session.host, range)).toEqual(expected)
  // The index dropped between two reads.
  session.table.clear()
  expect(await boundedRead(session.host, range)).toEqual(expected)
})

test.each(
  seeds.slice(0, process.env['SEEDS'] === undefined ? 8 : undefined)
)('a bounded readConversation gives what the whole one gives (seed %i)', async seed => {
  const log = generated(seed, 400)
  const { host } = fakeHost(log)
  const {
    readTurnIndexRow: _read,
    saveTurnIndex: _save,
    ...withoutIndex
  } = host as typeof host & {
    readTurnIndexRow?: unknown
    saveTurnIndex?: unknown
  }
  const ids = visibleIds(await wholeRead(host, {}))
  const outcome = async <T>(read: () => Promise<T>) =>
    read().then(
      value => ({ value }),
      (error: Error) => ({ error: error.message })
    )
  turnIndexSpacing.every = 40
  try {
    for (let i = 0; i < ids.length; i += 2)
      for (let j = i; j < ids.length; j += 3) {
        const input = { sessionId, fromTurn: ids[i]!, toTurn: ids[j]! }
        expect(
          await outcome(() => readConversation(host, input, name))
        ).toEqual(
          await outcome(() =>
            readConversation(withoutIndex as typeof host, input, name)
          )
        )
      }
  } finally {
    turnIndexSpacing.every = TURN_INDEX_CHECKPOINT_EVERY
  }
})

test.each([
  'saveTurnIndex',
  'readTurnIndexRow'
] as const)('when the turn index fails (%s), the read is the whole read and the failure is reported', async failing => {
  const log = generated(4, 400)
  const { host } = fakeHost(log)
  const ids = visibleIds(await wholeRead(host, {}))
  const range = { fromTurn: ids[2]!, toTurn: ids[5]! }
  const broken = {
    ...host,
    [failing]: () => {
      throw new Error('SQLITE_BUSY: database is locked')
    }
  } as typeof host
  const diagnostics: { message: string; sessionId: string }[] = []
  const diagnose = (diagnostic: { message: string; sessionId: string }) =>
    diagnostics.push(diagnostic)
  expect(
    await collect(
      readTurns(broken, { sessionId, ...range }, name, undefined, diagnose)
    )
  ).toEqual(await wholeRead(host, range))
  const {
    readTurnIndexRow: _read,
    saveTurnIndex: _save,
    ...withoutIndex
  } = host as typeof host & {
    readTurnIndexRow?: unknown
    saveTurnIndex?: unknown
  }
  expect(
    await readConversation(
      broken,
      { sessionId, ...range },
      name,
      undefined,
      diagnose
    )
  ).toEqual(
    await readConversation(
      withoutIndex as typeof host,
      { sessionId, ...range },
      name
    )
  )
  expect(diagnostics).toHaveLength(2)
  for (const diagnostic of diagnostics) {
    expect(diagnostic.sessionId).toBe(sessionId)
    expect(diagnostic.message).toContain('SQLITE_BUSY: database is locked')
  }
})

test.each([
  3, 4, 9
])('a bounded read names each turn by the turnId its entries carry (seed %i)', async seed => {
  const log = generated(seed, 400)
  const { host } = fakeHost(log)
  const byId = new Map(log.map(item => [item.id, item]))
  const ids = visibleIds(await wholeRead(host, {}))
  const range = {
    fromTurn: ids[Math.floor(ids.length / 2)]!,
    toTurn: ids.at(-1)!
  }
  const parts = await boundedRead(host, range)
  expect(parts).toEqual(await wholeRead(host, range))
  const turns = (parts ?? []).filter(part => part.kind === 'turn')
  expect(turns.length).toBeGreaterThan(0)
  for (const turn of turns)
    for (const answer of turn.answers) {
      const carried = byId.get(answer.id)?.turnId
      if (carried !== undefined) expect(turn.vendorTurnId).toBe(carried)
    }
  expect(turns.some(turn => turn.vendorTurnId !== null)).toBe(true)
})

const messageKeys = (log: readonly LogEntry[]): string[] => {
  const keys = new Set<string>()
  for (const item of log)
    if (item.type === 'message.user') {
      keys.add(item.id)
      if (item.messageId !== undefined) keys.add(item.messageId)
    }
  return [...keys]
}

const settled = async <T>(read: () => T | Promise<T>) => {
  try {
    return { value: await read() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** Compare each selected user-message key in both directions and modes. */
const expectMessageWindows = async (
  host: ReturnType<typeof fakeHost>['host'],
  keys: readonly string[]
) => {
  const {
    readTurnIndexRow: _read,
    saveTurnIndex: _save,
    ...withoutIndex
  } = host
  expect(keys.length).toBeGreaterThan(0)
  let compared = 0
  for (const messageId of keys)
    for (const original of [false, true])
      for (const input of [
        { above: { messageId }, original },
        { below: { messageId }, original }
      ]) {
        const withIndex = await settled(() =>
          collect(readTurns(host, { sessionId, ...input }, name))
        )
        const whole = await settled(() =>
          collect(readTurns(withoutIndex, { sessionId, ...input }, name))
        )
        expect(withIndex).toEqual(whole)
        if ('value' in withIndex) compared++
      }
  expect(compared).toBeGreaterThan(0)
}

test.each(
  seeds.slice(0, 4)
)('above and below match the whole read for every message (seed %i)', async seed => {
  turnIndexSpacing.every = 40
  try {
    const { host } = fakeHost(generated(seed, 280))
    const { entries } = await projectHistoryInPages(host, sessionId)
    await expectMessageWindows(host, messageKeys(entries))
  } finally {
    turnIndexSpacing.every = TURN_INDEX_CHECKPOINT_EVERY
  }
})

test('above and below match the whole read on a long log, including compaction, restore and an earlier request', async () => {
  // This prefix ends as m13 binds to its turn. It needs the checkpoint
  // after the restore, as well as the earlier page and checkpoint edges.
  const log = generated(26, 103)
  const { host } = fakeHost(log)
  const every = 40
  turnIndexSpacing.every = every
  try {
    const { entries } = await projectHistoryInPages(host, sessionId)
    const head = await extendTurnIndex(host, sessionId, { name, every })
    expect(head.checkpoints.map(checkpoint => checkpoint.position)).toEqual([
      40, 80
    ])
    expect(head.cuts.map(cut => entries[cut.at]?.type)).toEqual([
      'session.compacted',
      'session.restored'
    ])

    // m1 and m15 are the first and last messages. m5 through m8
    // straddle checkpoint 40, m10 and m11 the 64-row page edge, and
    // m12 and m13 checkpoint 80 and the restore.
    const sample = [
      'm1',
      'm3',
      'm5',
      'm6',
      'm7',
      'm8',
      'm10',
      'm11',
      'm12',
      'm13',
      'm15'
    ]
    const pivots = entries.filter(
      item =>
        item.type === 'message.user' && sample.includes(item.messageId ?? '')
    )
    expect(pivots).toHaveLength(sample.length)
    await expectMessageWindows(host, messageKeys(pivots))

    const first = turnOfMessage(head, 'm1')
    const afterRestore = turnOfMessage(head, 'm13')
    const beforeDecision = turnOfMessage(head, 'm8')
    if (
      first === undefined ||
      afterRestore === undefined ||
      beforeDecision === undefined
    )
      throw new Error('Expected the fixture pivots to bind to turns.')
    expect(
      (
        await readTurnWindow(
          host,
          sessionId,
          { toTurn: first },
          { name, every }
        )
      )?.coversEnd
    ).toBe(false)
    expect(
      (
        await readTurnWindow(
          host,
          sessionId,
          { fromTurn: afterRestore },
          { name, every }
        )
      )?.offset
    ).toBe(80)

    const readRows: number[] = []
    const traced = {
      ...host,
      readTurnIndexRow(id: typeof sessionId, row: number) {
        readRows.push(row)
        return host.readTurnIndexRow(id, row)
      }
    }
    const window = await readTurnWindow(
      traced,
      sessionId,
      { fromTurn: beforeDecision },
      { name, every }
    )
    const request = entries.find(
      item => item.type === 'approval.requested' && item.approvalId === 'a11'
    )
    const decision = entries.find(
      item => item.type === 'approval.resolved' && item.approvalId === 'a11'
    )
    expect(readRows).toContain(head.checkpoints[0]?.row)
    expect(window?.offset).toBe(0)
    expect(window?.entries).toEqual(expect.arrayContaining([request, decision]))
  } finally {
    turnIndexSpacing.every = TURN_INDEX_CHECKPOINT_EVERY
  }
})

test('a decision requested before the window matches the whole read', async () => {
  const log = turns(
    Array.from({ length: 24 }, (_, index) => `message ${index + 1}`)
  )
  log.splice(
    2,
    0,
    entry('approval', {
      type: 'approval.requested',
      turnId: 'vendor-1',
      approvalId: 'early',
      subject: { kind: 'other', title: 'Allow the early step?' },
      choices: []
    })
  )
  const late = log.findIndex(item => item.id === 'e201')
  log.splice(
    late + 1,
    0,
    entry('decision', {
      type: 'approval.resolved',
      turnId: 'vendor-21',
      approvalId: 'early',
      outcome: 'approved',
      choiceId: 'yes'
    })
  )
  turnIndexSpacing.every = 12
  try {
    const session = fakeHost(log)
    const projected = await projectHistoryInPages(session.host, sessionId)
    const message = projected.entries.find(
      item => item.type === 'message.user' && item.messageId === 'message-22'
    )
    expect(message).toBeDefined()
    const {
      readTurnIndexRow: _read,
      saveTurnIndex: _save,
      ...withoutIndex
    } = session.host
    const input = {
      sessionId,
      below: { messageId: 'message-22' }
    }
    expect(await collect(readTurns(session.host, input, name))).toEqual(
      await collect(readTurns(withoutIndex, input, name))
    )
    const head = await extendTurnIndex(session.host, sessionId, {
      name,
      every: 12
    })
    const turn = turnOfMessage(head, 'message-22')
    expect(turn).toBeDefined()
    const part = await readTurnWindow(
      session.host,
      sessionId,
      { fromTurn: turn! },
      { name, every: 12 }
    )
    expect(part).toBeDefined()
    expect(part!.offset).toBeGreaterThan(0)
    expect(part!.entries.some(item => item.id === message!.id)).toBe(true)
  } finally {
    turnIndexSpacing.every = TURN_INDEX_CHECKPOINT_EVERY
  }
})

test('a summary planned from the message window matches one planned from the whole log', async () => {
  turnIndexSpacing.every = 40
  try {
    const log = generated(8, 240)
    const { host } = fakeHost(log)
    const projected = await projectHistoryInPages(host, sessionId)
    const head = await extendTurnIndex(host, sessionId, { name, every: 40 })
    const comparable = (
      plan: Pick<
        ReturnType<typeof planSummary>,
        'slice' | 'pivotUserPreview' | 'collapsedLastItem'
      >
    ) => ({
      slice: plan.slice,
      pivotUserPreview: plan.pivotUserPreview,
      collapsedLast: plan.collapsedLastItem
    })
    let compared = 0
    for (const messageId of messageKeys(projected.entries)) {
      const turn = turnOfMessage(head, messageId)
      if (turn === undefined) continue
      for (const direction of ['up', 'down'] as const) {
        const input = {
          sessionId,
          direction,
          at: { messageId }
        }
        const whole = await settled(() =>
          Promise.resolve(
            planSummary(input, projected.entries, projected.initialBindingId)
          )
        )
        const part = await readTurnWindow(
          host,
          sessionId,
          direction === 'down' ? { fromTurn: turn } : { toTurn: turn },
          { name, every: 40 }
        )
        if (part === undefined) {
          expect(whole).toHaveProperty('error')
          continue
        }
        const windowed = await settled(() =>
          Promise.resolve(
            planSummary(input, part.entries, part.initialBindingId, false, {
              offset: part.offset,
              index: part.index
            })
          )
        )
        if ('value' in whole && 'value' in windowed) {
          expect(comparable(windowed.value)).toEqual(comparable(whole.value))
          compared++
        } else expect(windowed).toEqual(whole)
      }
    }
    expect(compared).toBeGreaterThan(0)
  } finally {
    turnIndexSpacing.every = TURN_INDEX_CHECKPOINT_EVERY
  }
})

test('after a relaunch, summarizing above an old message still forks', async () => {
  const history = turns(['one', 'two', 'three', 'four'])
  const original = 'original-binding'
  const definition = {
    sessionId,
    providerId: 'fake' as const,
    incarnation: 'relaunched',
    settings: { model: 'm' },
    declaredTools: { hash: 'none', tools: [] },
    bodyVersion: 1
  }
  const entries = history.map((change, index) => ({
    type: 'change' as const,
    cursor: { entry: index + 1, eventIndex: null as null },
    incarnation: original,
    definition,
    resume: undefined,
    change
  }))
  const table = new Map<number, unknown>()
  let indexed = 0
  let forks = 0
  const resume = { vendorSessionId: 'vendor' }
  const snapshot = () => ({
    sessionId,
    segments: [
      {
        incarnation: undefined,
        base: 0,
        last: entries.length,
        bindings: [],
        seeds: new Map()
      }
    ],
    historyRevision: entries.length,
    through: undefined,
    definition,
    resume,
    tail: {
      incarnation: definition.incarnation,
      position: entries.length,
      entry: entries.length
    },
    entries
  })
  const host = {
    readHistory: () => snapshot(),
    historySnapshot: () => snapshot(),
    *historyPages(
      view: { segments: readonly { last: number }[] },
      options: { after?: { entry: number } } = {}
    ) {
      const end = view.segments[0]?.last ?? 0
      for (let from = options.after?.entry ?? 0; from < end; from++) {
        const row = entries[from]
        if (row !== undefined) yield [row]
      }
    },
    readTurnIndexRow: (_id: string, row: number) =>
      structuredClone(table.get(row)),
    saveTurnIndex: (
      _id: string,
      written: readonly { id: number; value: unknown }[],
      fresh: boolean
    ) => {
      indexed++
      if (fresh) table.clear()
      for (const row of written) table.set(row.id, structuredClone(row.value))
    },
    sessionSnapshot: () => ({
      idle: true,
      agentGone: false,
      pendingHandoff: null
    }),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async (input: {
      start?: { kind: string; point?: { kind: string } }
    }) => {
      if (input.start?.kind === 'fork') {
        forks++
        expect(input.start.point).toMatchObject({ kind: 'through-turn' })
        throw new Error('fork started')
      }
      throw new Error('fresh agent')
    },
    send: async () => {
      throw new Error('sent')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  }
  const result = await summarizeRange(
    host as never,
    {
      sessionId,
      above: { messageId: 'message-2' },
      fallback: false
    },
    { sessionDirectory: () => '', scratchTarget: async source => source }
  )
  expect(indexed).toBeGreaterThan(0)
  expect(forks).toBe(1)
  expect(result).toMatchObject({ text: null, reason: 'fork started' })
})

test('a windowed summary keeps the saved model and settings', async () => {
  const history = turns(['one', 'two', 'three'])
  const selection = logEntrySchema.parse({
    formatVersion: 1,
    id: 'selection',
    sessionId,
    at: 100,
    type: 'session.selection',
    model: 'chosen-model',
    settings: { effort: 'high' },
    contextWindow: { tokens: 1000, source: 'vendor' },
    previousContext: null
  })
  const definition = {
    sessionId,
    providerId: 'fake' as const,
    incarnation: 'binding',
    settings: { model: 'm' },
    declaredTools: { hash: 'none', tools: [] },
    bodyVersion: 1
  }
  const entries = [...history, selection].map((change, index) => ({
    type: 'change' as const,
    cursor: { entry: index + 1, eventIndex: null as null },
    incarnation: definition.incarnation,
    definition,
    resume: undefined,
    change
  }))
  const table = new Map<number, unknown>()
  let indexed = 0
  let settings: Record<string, unknown> | undefined
  const snapshot = () => ({
    sessionId,
    segments: [
      {
        incarnation: undefined,
        base: 0,
        last: entries.length,
        bindings: [],
        seeds: new Map()
      }
    ],
    historyRevision: entries.length,
    through: undefined,
    definition,
    resume: undefined,
    tail: {
      incarnation: definition.incarnation,
      position: entries.length,
      entry: entries.length
    },
    entries
  })
  const host = {
    readHistory: () => snapshot(),
    historySnapshot: () => snapshot(),
    *historyPages(
      view: { segments: readonly { last: number }[] },
      options: { after?: { entry: number } } = {}
    ) {
      const end = view.segments[0]?.last ?? 0
      for (let from = options.after?.entry ?? 0; from < end; from++) {
        const row = entries[from]
        if (row !== undefined) yield [row]
      }
    },
    readTurnIndexRow: (_id: string, row: number) =>
      structuredClone(table.get(row)),
    saveTurnIndex: (
      _id: string,
      written: readonly { id: number; value: unknown }[],
      fresh: boolean
    ) => {
      indexed++
      if (fresh) table.clear()
      for (const row of written) table.set(row.id, structuredClone(row.value))
    },
    sessionSnapshot: () => ({
      idle: true,
      agentGone: true,
      pendingHandoff: null,
      expected: { historyRevision: entries.length }
    }),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async () => 'scratch',
    send: async () => {
      throw new Error('fresh marker')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  }
  const result = await summarizeRange(
    host as never,
    { sessionId, above: { messageId: 'message-2' } },
    {
      sessionDirectory: () => '',
      scratchTarget: async source => {
        settings = source.settings
        return source
      }
    }
  )
  expect(indexed).toBeGreaterThan(0)
  expect(result).toMatchObject({ text: null, reason: 'fresh marker' })
  expect(settings).toMatchObject({
    model: 'chosen-model',
    effort: 'high',
    settings: { effort: 'high' }
  })
})

test('a window and its fork share one snapshot when a row is appended', async () => {
  const history = turns(['one', 'two', 'three', 'four'])
  const definition = {
    sessionId,
    providerId: 'fake' as const,
    incarnation: 'binding',
    settings: { model: 'm' },
    declaredTools: { hash: 'none', tools: [] },
    bodyVersion: 1
  }
  const row = (change: LogEntry, index: number) => ({
    type: 'change' as const,
    cursor: { entry: index + 1, eventIndex: null as null },
    incarnation: definition.incarnation,
    definition,
    resume: undefined,
    change
  })
  const entries = history.map(row)
  const appended = entry('appended', { type: 'notice', message: 'later' })
  const withAppend = [...entries, row(appended, entries.length)]
  const table = new Map<number, unknown>()
  let snaps = 0
  const seen = new Set<number>()
  let forkRevision: number | undefined
  const viewOf = (revision: number, count: number) => ({
    sessionId,
    segments: [
      {
        incarnation: undefined,
        base: 0,
        last: count,
        bindings: [],
        seeds: new Map()
      }
    ],
    historyRevision: revision,
    through: undefined,
    definition,
    resume: { vendorSessionId: 'vendor' },
    tail: {
      incarnation: definition.incarnation,
      position: count,
      entry: count
    },
    entries: withAppend.slice(0, count)
  })
  const host = {
    readHistory: () => {
      snaps++
      return viewOf(100 + snaps, withAppend.length)
    },
    historySnapshot: () => {
      snaps++
      // The first look is the log the summary plans from. A later look
      // sees the row appended while that plan was being built.
      return snaps === 1
        ? viewOf(1, entries.length)
        : viewOf(snaps, withAppend.length)
    },
    *historyPages(
      view: { historyRevision: number; segments: readonly { last: number }[] },
      options: { after?: { entry: number } } = {}
    ) {
      seen.add(view.historyRevision)
      const end = view.segments[0]?.last ?? 0
      for (let from = options.after?.entry ?? 0; from < end; from++) {
        const item = withAppend[from]
        if (item !== undefined) yield [item]
      }
    },
    readTurnIndexRow: (_id: string, rowId: number) =>
      structuredClone(table.get(rowId)),
    saveTurnIndex: (
      _id: string,
      written: readonly { id: number; value: unknown }[],
      fresh: boolean
    ) => {
      if (fresh) table.clear()
      for (const item of written)
        table.set(item.id, structuredClone(item.value))
    },
    sessionSnapshot: () => ({
      idle: true,
      agentGone: false,
      pendingHandoff: null
    }),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async (input: {
      start?: { kind: string; expected?: { historyRevision: number } }
    }) => {
      forkRevision = input.start?.expected?.historyRevision
      throw new Error('fork started')
    },
    send: async () => {
      throw new Error('sent')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  }
  const result = await summarizeRange(
    host as never,
    {
      sessionId,
      above: { messageId: 'message-2' },
      fallback: false
    },
    { sessionDirectory: () => '', scratchTarget: async source => source }
  )
  expect(result).toMatchObject({ text: null, reason: 'fork started' })
  expect(seen.size).toBe(1)
  expect(forkRevision).toBe([...seen][0])
  expect(snaps).toBe(1)
})

test('below with original keeps a decision request that a compaction replaced', async () => {
  // Seed 46, 170 steps, spacing 12, below m5: a decision sits under a
  // compaction, and its request is outside the top-level items.
  const log = generated(46, 170)
  turnIndexSpacing.every = 12
  try {
    const session = fakeHost(log)
    const {
      readTurnIndexRow: _read,
      saveTurnIndex: _save,
      ...withoutIndex
    } = session.host
    const input = {
      sessionId,
      below: { messageId: 'm5' },
      original: true
    }
    const windowed = await collect(readTurns(session.host, input, name))
    const whole = await collect(readTurns(withoutIndex, input, name))
    const requests = (parts: readonly ConversationPart[]) =>
      parts.flatMap(part => (part.kind === 'turn' ? part.requests : []))
    expect(
      requests(whole).some(
        item => item.decision !== null && item.request !== null
      )
    ).toBe(true)
    expect(requests(windowed)).toEqual(requests(whole))
    expect(windowed).toEqual(whole)
  } finally {
    turnIndexSpacing.every = TURN_INDEX_CHECKPOINT_EVERY
  }
})

test('a resumed index drops only the alias a batch delivery replaced', async () => {
  const index = (host: ReturnType<typeof fakeHost>['host']) =>
    extendTurnIndex(host, sessionId, { name })
  const append = (session: ReturnType<typeof fakeHost>, events: LogEntry[]) => {
    for (const event of events) {
      const sample = session.rows[0]
      if (sample?.type !== 'batch' || sample.batch === undefined)
        throw new Error('missing batch row')
      session.rows.push({
        ...sample,
        cursor: { entry: session.rows.length + 1, eventIndex: null },
        batch: {
          ...sample.batch,
          savedSeq: session.rows.length + 1,
          display: [{ type: 'event', key: event.id as SourceKey, event }]
        }
      })
    }
    session.state.through = session.rows.length
  }
  const entryKey = (
    head: Awaited<ReturnType<typeof index>>,
    messageId: string
  ) => {
    const turn = turnOfMessage(head, messageId)
    const key = head.messages.find(
      ([candidate, turnId]) => turnId === turn && candidate !== messageId
    )?.[0]
    if (key === undefined) throw new Error(`no entry id for ${messageId}`)
    return key
  }
  // A batch row with no messageId replaces the opening message, but the
  // builder cannot name every entry id. The old alias stays.
  const kept = fakeHost(turns(['one']))
  const opened = await index(kept.host)
  const opening = entryKey(opened, 'message-1')
  expect(turnOfMessage(opened, 'message-1')).toBe('T1')
  expect(turnOfMessage(opened, opening)).toBe('T1')
  append(kept, [
    entry('unnamed-batch', {
      type: 'message.user',
      batchId: 'batch',
      text: 'unnamed',
      steer: false,
      turnId: 'vendor-1'
    })
  ])
  const still = await index(kept.host)
  const unnamed = still.messages.find(
    ([key, turnId]) => turnId === 'T1' && key !== 'message-1' && key !== opening
  )?.[0]
  expect(turnOfMessage(still, 'message-1')).toBe('T1')
  expect(turnOfMessage(still, opening)).toBe('T1')
  expect(unnamed).toBeDefined()
  expect(turnOfMessage(still, unnamed ?? '')).toBe('T1')

  // The first batch delivery takes the turn's opening message. Both the
  // entry id and the messageId the head saved for it are stale.
  const replaced = fakeHost(turns(['one']))
  const before = await index(replaced.host)
  const stale = entryKey(before, 'message-1')
  expect(turnOfMessage(before, 'message-1')).toBe('T1')
  append(replaced, [
    entry('batch-row', {
      type: 'message.user',
      batchId: 'batch',
      messageId: 'replaced',
      text: 'replaced',
      steer: false,
      unconfirmed: true
    }),
    entry('batch-delivered', {
      type: 'message.resolved',
      messageId: 'replaced',
      outcome: 'delivered',
      turnId: 'vendor-1'
    })
  ])
  const after = await index(replaced.host)
  const bound = entryKey(after, 'replaced')
  expect(turnOfMessage(after, 'replaced')).toBe('T1')
  expect(turnOfMessage(after, bound)).toBe('T1')
  expect(turnOfMessage(after, 'message-1')).toBeUndefined()
  expect(turnOfMessage(after, stale)).toBeUndefined()
})

test('a forkable window folds a rebound in its tail without reading the log again', async () => {
  const history = turns(['one', 'two', 'three', 'four'])
  history.push(
    entry('rebound', {
      type: 'session.rebound',
      fromBindingId: 'binding',
      toBindingId: 'rebound-binding',
      hostTools: [],
      handoff: null
    })
  )
  const definition = {
    sessionId,
    providerId: 'fake' as const,
    incarnation: 'binding',
    settings: { model: 'm' },
    declaredTools: { hash: 'none', tools: [] },
    bodyVersion: 1
  }
  const entries = history.map((change, index) => ({
    type: 'change' as const,
    cursor: { entry: index + 1, eventIndex: null as null },
    incarnation: definition.incarnation,
    definition,
    resume: undefined,
    change
  }))
  const table = new Map<number, unknown>()
  let reads = 0
  let indexed = 0
  let forks = 0
  let pagedAfter = 0
  const snapshot = () => ({
    sessionId,
    segments: [
      {
        incarnation: undefined,
        base: 0,
        last: entries.length,
        bindings: [],
        seeds: new Map()
      }
    ],
    historyRevision: entries.length,
    through: undefined,
    definition,
    resume: { vendorSessionId: 'vendor' },
    tail: {
      incarnation: definition.incarnation,
      position: entries.length,
      entry: entries.length
    },
    entries
  })
  const host = {
    readHistory: () => {
      reads++
      return snapshot()
    },
    historySnapshot: () => snapshot(),
    *historyPages(
      view: { segments: readonly { last: number }[] },
      options: { after?: { entry: number } } = {}
    ) {
      if (options.after !== undefined) pagedAfter++
      const end = view.segments[0]?.last ?? 0
      // One row a page, so the window can stop before the rebound.
      for (let from = options.after?.entry ?? 0; from < end; from++) {
        const row = entries[from]
        if (row !== undefined) yield [row]
      }
    },
    readTurnIndexRow: (_id: string, row: number) =>
      structuredClone(table.get(row)),
    saveTurnIndex: (
      _id: string,
      written: readonly { id: number; value: unknown }[],
      fresh: boolean
    ) => {
      indexed++
      if (fresh) table.clear()
      for (const row of written) table.set(row.id, structuredClone(row.value))
    },
    sessionSnapshot: () => ({
      idle: true,
      agentGone: false,
      pendingHandoff: null
    }),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async () => {
      forks++
      throw new Error('fork started')
    },
    send: async () => {
      throw new Error('sent')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  }
  const result = await summarizeRange(
    host as never,
    {
      sessionId,
      above: { messageId: 'message-2' },
      fallback: false
    },
    { sessionDirectory: () => '', scratchTarget: async source => source }
  )
  expect(indexed).toBeGreaterThan(0)
  expect(forks).toBe(0)
  expect(reads).toBe(0)
  expect(pagedAfter).toBe(0)
  expect(result).toMatchObject({
    text: null,
    reason: 'A fork of the source agent is unavailable.'
  })
})

test('a summary range without a window refreshes the fork revision', async () => {
  const definition = {
    sessionId,
    providerId: 'fake' as const,
    incarnation: 'binding',
    settings: { model: 'm' },
    declaredTools: { hash: 'none', tools: [] },
    bodyVersion: 1
  }
  const entries = turns(['one']).map((change, index) => ({
    type: 'change' as const,
    cursor: { entry: index + 1, eventIndex: null as null },
    incarnation: definition.incarnation,
    definition,
    resume: undefined,
    change
  }))
  let reads = 0
  let revision: number | undefined
  const host = {
    readHistory: () => {
      reads++
      return {
        sessionId,
        historyRevision: reads,
        definition,
        resume: { vendorSessionId: 'vendor' },
        entries
      }
    },
    sessionSnapshot: () => ({
      idle: true,
      agentGone: false,
      pendingHandoff: null
    }),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async (input: {
      start?: { expected?: { historyRevision: number } }
    }) => {
      revision = input.start?.expected?.historyRevision
      throw new Error('fork started')
    },
    send: async () => {
      throw new Error('sent')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  }
  const result = await summarizeRange(
    host as never,
    { sessionId, fallback: false },
    { sessionDirectory: () => '', scratchTarget: async source => source }
  )
  expect(result).toMatchObject({ text: null, reason: 'fork started' })
  expect(reads).toBe(2)
  expect(revision).toBe(2)
})

test('a warm summary above a message decodes only the window', async () => {
  // 250 turns are 1,000 rows. Above message 16 is one checkpoint gap, about
  // 64 rows. The selection sits at the end. A warm index already folded it,
  // so setup must not decode the other pages.
  const history = turns(
    Array.from({ length: 250 }, (_, index) => `message ${index + 1}`)
  )
  const selection = logEntrySchema.parse({
    formatVersion: 1,
    id: 'selection',
    sessionId,
    at: 100,
    type: 'session.selection',
    model: 'chosen-model',
    settings: { effort: 'high' },
    contextWindow: { tokens: 1000, source: 'vendor' },
    previousContext: null
  })
  const definition = {
    sessionId,
    providerId: 'fake' as const,
    incarnation: 'binding',
    settings: { model: 'm' },
    declaredTools: { hash: 'none', tools: [] },
    bodyVersion: 1
  }
  const entries = [...history, selection].map((change, index) => ({
    type: 'change' as const,
    cursor: { entry: index + 1, eventIndex: null as null },
    incarnation: definition.incarnation,
    definition,
    resume: undefined,
    change
  }))
  const table = new Map<number, unknown>()
  let decoded = 0
  let counting = false
  let settings: Record<string, unknown> | undefined
  const snapshot = () => ({
    sessionId,
    segments: [
      {
        incarnation: undefined,
        base: 0,
        last: entries.length,
        bindings: [],
        seeds: new Map()
      }
    ],
    historyRevision: entries.length,
    through: undefined,
    definition,
    resume: undefined,
    tail: {
      incarnation: definition.incarnation,
      position: entries.length,
      entry: entries.length
    },
    entries
  })
  const host = {
    readHistory: () => snapshot(),
    historySnapshot: () => snapshot(),
    *historyPages(
      view: { segments: readonly { last: number }[] },
      options: { after?: { entry: number } } = {}
    ) {
      const end = view.segments[0]?.last ?? 0
      for (let from = options.after?.entry ?? 0; from < end; from++) {
        const row = entries[from]
        if (row === undefined) continue
        if (counting) decoded++
        yield [row]
      }
    },
    readTurnIndexRow: (_id: string, row: number) =>
      structuredClone(table.get(row)),
    saveTurnIndex: (
      _id: string,
      written: readonly { id: number; value: unknown }[],
      fresh: boolean
    ) => {
      if (fresh) table.clear()
      for (const row of written) table.set(row.id, structuredClone(row.value))
    },
    sessionSnapshot: () => ({
      idle: true,
      agentGone: true,
      pendingHandoff: null,
      expected: { historyRevision: entries.length }
    }),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async () => 'scratch',
    send: async () => {
      throw new Error('fresh marker')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  }
  turnIndexSpacing.every = 64
  try {
    await extendTurnIndex(host as never, sessionId, { name, every: 64 })
    counting = true
    const result = await summarizeRange(
      host as never,
      { sessionId, above: { messageId: 'message-16' } },
      {
        sessionDirectory: () => '',
        scratchTarget: async source => {
          settings = source.settings
          return source
        }
      }
    )
    expect(result).toMatchObject({ text: null, reason: 'fresh marker' })
    expect(decoded).toBeGreaterThan(0)
    expect(decoded).toBeLessThan(128)
    expect(settings).toMatchObject({
      model: 'chosen-model',
      effort: 'high',
      settings: { effort: 'high' }
    })
  } finally {
    turnIndexSpacing.every = TURN_INDEX_CHECKPOINT_EVERY
  }
})

test('a warm summary after a relaunch uses the new incarnation settings', async () => {
  // The index already folded a selection on the old incarnation. A
  // same-model relaunch appends rows with none. The warm path has to
  // follow the new definition, as the whole read does.
  const history = turns(['one', 'two'])
  const selection = logEntrySchema.parse({
    formatVersion: 1,
    id: 'selection',
    sessionId,
    at: 100,
    type: 'session.selection',
    model: 'chosen-model',
    settings: { effort: 'high' },
    contextWindow: { tokens: 1000, source: 'vendor' },
    previousContext: null
  })
  const original = {
    sessionId,
    providerId: 'fake' as const,
    incarnation: 'original',
    settings: { model: 'm' },
    declaredTools: { hash: 'none', tools: [] },
    bodyVersion: 1
  }
  const relaunched = {
    ...original,
    incarnation: 'relaunched',
    settings: { model: 'm', fresh: true }
  }
  const oldRows = [...history, selection].map((change, index) => ({
    type: 'change' as const,
    cursor: { entry: index + 1, eventIndex: null as null },
    incarnation: original.incarnation,
    definition: original,
    resume: undefined,
    change
  }))
  const later = entry('later', {
    type: 'message.user',
    messageId: 'message-later',
    text: 'after relaunch',
    steer: false
  })
  const entries = [
    ...oldRows,
    {
      type: 'change' as const,
      cursor: { entry: oldRows.length + 1, eventIndex: null as null },
      incarnation: relaunched.incarnation,
      definition: relaunched,
      resume: undefined,
      change: later
    }
  ]
  let launched = false
  const table = new Map<number, unknown>()
  let settings: Record<string, unknown> | undefined
  const snapshot = () => {
    const covered = launched ? entries.length : oldRows.length
    const definition = launched ? relaunched : original
    return {
      sessionId,
      segments: launched
        ? [
            {
              incarnation: undefined,
              base: 0,
              last: oldRows.length,
              bindings: [],
              seeds: new Map()
            },
            {
              incarnation: relaunched.incarnation,
              base: oldRows.length,
              last: entries.length,
              bindings: [],
              seeds: new Map()
            }
          ]
        : [
            {
              incarnation: undefined,
              base: 0,
              last: covered,
              bindings: [],
              seeds: new Map()
            }
          ],
      historyRevision: covered,
      through: undefined,
      definition,
      resume: undefined,
      tail: {
        incarnation: definition.incarnation,
        position: covered,
        entry: covered
      },
      entries: entries.slice(0, covered)
    }
  }
  const host = {
    readHistory: () => snapshot(),
    historySnapshot: () => snapshot(),
    *historyPages(
      view: { segments: readonly { last: number }[] },
      options: { after?: { entry: number } } = {}
    ) {
      const end = view.segments.at(-1)?.last ?? 0
      for (let from = options.after?.entry ?? 0; from < end; from++) {
        const row = entries[from]
        if (row !== undefined && row.cursor.entry <= end) yield [row]
      }
    },
    readTurnIndexRow: (_id: string, row: number) =>
      structuredClone(table.get(row)),
    saveTurnIndex: (
      _id: string,
      written: readonly { id: number; value: unknown }[],
      fresh: boolean
    ) => {
      if (fresh) table.clear()
      for (const row of written) table.set(row.id, structuredClone(row.value))
    },
    sessionSnapshot: () => ({
      idle: true,
      agentGone: true,
      pendingHandoff: null,
      expected: { historyRevision: launched ? entries.length : oldRows.length }
    }),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async () => 'scratch',
    send: async () => {
      throw new Error('fresh marker')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  }
  await extendTurnIndex(host as never, sessionId, { name })
  launched = true
  const result = await summarizeRange(
    host as never,
    { sessionId, above: { messageId: 'message-2' } },
    {
      sessionDirectory: () => '',
      scratchTarget: async source => {
        settings = source.settings
        return source
      }
    }
  )
  expect(result).toMatchObject({ text: null, reason: 'fresh marker' })
  expect(settings).toEqual({ model: 'm', fresh: true })
})
