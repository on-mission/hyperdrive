import { expect, test } from 'vitest'
import type { JsonValue } from '../../events/json.js'
import { unreadModelName } from '../../events/model-name.js'
import type { LogEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import type { ProviderId, SessionId } from '../../events/values.js'
import type {
  HistoryEntry,
  SessionDefinition
} from '../../host/session-store.js'
import type { Incarnation, SourceKey } from '../../keeper/record.js'
import { indexedForkTurn, prepareForkIndex } from '../fork-index.js'
import { eventId, projectHistory } from '../history.js'
import { TurnIndex } from '../turn-index.js'
import { extendTurnIndex, type TurnIndexHead } from '../turn-index-cache.js'
import { turnFacts } from '../turns.js'
import { turns } from './history-fixture.js'
import {
  definition,
  fakeHost,
  name,
  sessionId
} from './turn-index-fake-host.js'
import { generated } from './turn-index-generator.js'

/**
 * Independently of the cache's own rules: every position a whole build
 * attributes to each turn (what resolve() names for the turn, its message,
 * its answer and its tools; its items and their rebinding; its start), and
 * each cut as the whole build's cuts report it.
 */
const oracle = (rows: readonly HistoryEntry<JsonValue>[]) => {
  const entries = projectHistory(sessionId, {
    entries: [...rows],
    historyRevision: rows.length,
    definition,
    resume: undefined
  }).entries
  const positions = new Map(entries.map((entry, at) => [entry.id, at]))
  const cutAt: { at: number; positions: readonly number[] }[] = []
  const builder = TurnIndex.builder(null, undefined, {
    cut: (at, cut) => cutAt.push({ at, positions: cut })
  })
  for (const entry of entries) builder.push(entry)
  const whole = builder.finish()
  const attributed = new Map<string, number[]>()
  for (const turn of whole.turns) {
    const refs = [
      turn.id,
      TurnId.you(turn.id),
      TurnId.agent(turn.id),
      ...turn.tools.map(tool => tool.id)
    ]
    attributed.set(
      turn.id,
      refs
        .flatMap(ref => whole.resolve(ref) ?? [])
        .flatMap(id => {
          const at = positions.get(id)
          return at === undefined ? [] : [at]
        })
    )
  }
  for (const item of whole.items) {
    if (item.turn === null) continue
    attributed
      .get(item.turn.id)
      ?.push(
        item.position,
        ...(item.reboundAt === undefined ? [] : [item.reboundAt])
      )
  }
  const turns = whole.turns.map(turn => {
    const found = attributed.get(turn.id) ?? []
    return { id: turn.id, first: Math.min(...found), last: Math.max(...found) }
  })
  const firstOf = new Map(turns.map(turn => [turn.id, turn.first]))
  const cuts = cutAt.map(({ at, positions: cut }) => {
    const entry = entries[at]
    const turnIds =
      entry?.type === 'session.compacted'
        ? entry.collapsedTurnIds
        : entry?.type === 'session.restored'
          ? entry.discardedTurnIds
          : []
    const firsts = turnIds.flatMap(id => {
      const first = firstOf.get(id)
      return first === undefined ? [] : [first]
    })
    return { at, smallest: Math.min(at, ...cut, ...firsts), turnIds }
  })
  return { position: entries.length, turns, cuts }
}

/** Each span holds every position the whole build attributes to its turn. */
const expectHolds = (
  head: TurnIndexHead,
  expected: ReturnType<typeof oracle>
) => {
  const spans = new Map(head.turns.map(span => [span.id, span]))
  for (const turn of expected.turns) {
    const span = spans.get(turn.id)
    expect(span?.first).toBeLessThanOrEqual(turn.first)
    expect(span?.last).toBeGreaterThanOrEqual(turn.last)
  }
}

test('fork cuts are keyed to the exact source version and survive an incremental completion', async () => {
  const events = turns(['first', 'second'])
  const { host, state } = fakeHost(events)
  const snapshot = host.historySnapshot
  host.historySnapshot = () => ({
    ...snapshot(sessionId),
    epoch: 'fork-epoch',
    version: String(state.through) as ReturnType<typeof snapshot>['version']
  })
  const rows = new Map<number, unknown>()
  const cutHost = {
    ...host,
    readForkIndexRow: (_session: SessionId, id: number) => rows.get(id),
    saveForkIndexRows: (
      _session: SessionId,
      batch: readonly { id: number; value: unknown }[]
    ) => {
      for (const { id, value } of batch) rows.set(id, structuredClone(value))
    }
  }
  const id = TurnId.nth(2)
  const lookup = () =>
    indexedForkTurn(cutHost, host.historySnapshot(sessionId), id)
  state.through = events.length - 1
  expect(lookup()).toBeUndefined()
  await prepareForkIndex(cutHost, sessionId, () => {})
  expect(lookup()).toMatchObject({ completed: null })
  state.through = events.length
  expect(lookup()).toBeUndefined()
  await prepareForkIndex(cutHost, sessionId, () => {})
  expect(lookup()).toMatchObject({
    completed: eventId(definition.incarnation, events.at(-1)!.id),
    vendorTurnId: 'vendor-2',
    cursor: { entry: events.length, eventIndex: 0 }
  })
})

test('a parked fork index resumes inside a release row from its committed facts', async () => {
  const { host, rows } = fakeHost(
    turns(Array.from({ length: 80 }, () => 'answer'))
  )
  const first = rows[0]!
  if (first.type !== 'batch') throw new Error('Expected a batch')
  const release = {
    ...first,
    batch: {
      ...first.batch,
      display: rows.flatMap(row =>
        row.type === 'batch' ? row.batch.display : []
      )
    }
  }
  const snapshot = host.historySnapshot
  host.historySnapshot = () => ({
    ...snapshot(sessionId),
    historyRevision: 1,
    epoch: 'fork-epoch',
    version: 'release' as ReturnType<typeof snapshot>['version']
  })
  const saved = new Map<number, unknown>()
  const batches: number[] = []
  const starts: number[] = []
  const cutHost = {
    ...host,
    *historyPages(
      _view: ReturnType<typeof snapshot>,
      options: { after?: { entry: number } } = {}
    ) {
      starts.push(options.after?.entry ?? 0)
      yield [release]
    },
    readForkIndexRow: (_id: SessionId, id: number) => saved.get(id),
    saveForkIndexRows: (
      _id: SessionId,
      batch: readonly { id: number; value: unknown }[]
    ) => {
      batches.push(batch.length - 1)
      for (const { id, value } of batch) saved.set(id, structuredClone(value))
    }
  }
  const id = TurnId.nth(80)
  await expect(
    prepareForkIndex(cutHost, sessionId, () => {
      if (batches.length === 1) throw new Error('parked')
    })
  ).rejects.toThrow('parked')
  expect(saved.get(0)).toMatchObject({
    row: 1,
    offset: expect.any(Number),
    turns: 64
  })
  expect(
    indexedForkTurn(cutHost, host.historySnapshot(sessionId), id)
  ).toBeUndefined()
  await prepareForkIndex(cutHost, sessionId, () => {})
  expect(starts).toEqual([0, 0])
  expect(batches).toEqual([128, 32])
  expect(
    indexedForkTurn(cutHost, host.historySnapshot(sessionId), id)
  ).toMatchObject({
    vendorTurnId: 'vendor-80',
    completed: eventId(definition.incarnation, 'e793')
  })
})

const seeds = Array.from(
  { length: Number(process.env['SEEDS'] ?? 12) },
  (_, seed) => seed + 1
)

test.each(
  seeds
)('a fresh turn index holds every turn span and cut (seed %i)', async seed => {
  const log = generated(seed, 400)
  const { host, rows } = fakeHost(log)
  const head = await extendTurnIndex(host, sessionId, { name, every: 40 })
  const expected = oracle(rows)
  expect(head.position).toBe(expected.position)
  expectHolds(head, expected)
  // Cuts reach back at least as far as the whole build's.
  expect(head.cuts.map(cut => [cut.at, cut.turnIds])).toEqual(
    expected.cuts.map(cut => [cut.at, cut.turnIds])
  )
  for (const [index, cut] of head.cuts.entries())
    expect(cut.smallest).toBeLessThanOrEqual(
      expected.cuts[index]?.smallest ?? -1
    )
  expect(head.checkpoints.map(checkpoint => checkpoint.row)).toEqual(
    head.checkpoints.map((_, index) => index + 1)
  )
})

test.each(
  seeds
)('a turn index extended from any earlier point is the one built fresh (seed %i)', async seed => {
  const log = generated(seed, 400)
  const fresh = fakeHost(log)
  await extendTurnIndex(fresh.host, sessionId, { name, every: 40 })
  for (const through of [1, 39, 40, 41, 97, 160, Math.floor(log.length / 2)]) {
    if (through >= log.length) continue
    const grown = fakeHost(log)
    grown.state.through = through
    await extendTurnIndex(grown.host, sessionId, { name, every: 40 })
    grown.state.through = log.length
    await extendTurnIndex(grown.host, sessionId, { name, every: 40 })
    // The same checkpoints, row for row.
    const rowsOf = (table: Map<number, unknown>) =>
      [...table.entries()].filter(([id]) => id !== 0).sort()
    expect(rowsOf(grown.table)).toEqual(rowsOf(fresh.table))
    expectHolds(grown.table.get(0) as TurnIndexHead, oracle(fresh.rows))
    const {
      turns: grownTurns,
      cuts: grownCuts,
      restoreAmbiguousMessages: grownAmbiguous,
      ...grownRest
    } = grown.table.get(0) as TurnIndexHead
    const {
      turns: freshTurns,
      cuts: freshCuts,
      restoreAmbiguousMessages: freshAmbiguous,
      ...freshRest
    } = fresh.table.get(0) as TurnIndexHead
    expect(grownRest).toEqual(freshRest)
    for (const key of freshAmbiguous ?? [])
      expect(grownAmbiguous).toContain(key)
    // Spans and cuts are bounds: as wide as fresh ones, or wider.
    expect(grownTurns.map(turn => turn.id)).toEqual(
      freshTurns.map(turn => turn.id)
    )
    for (const [index, turn] of grownTurns.entries()) {
      expect(turn.first).toBeLessThanOrEqual(freshTurns[index]!.first)
      expect(turn.last).toBeGreaterThanOrEqual(freshTurns[index]!.last)
    }
    expect(grownCuts.map(cut => [cut.at, cut.turnIds])).toEqual(
      freshCuts.map(cut => [cut.at, cut.turnIds])
    )
    for (const [index, cut] of grownCuts.entries())
      expect(cut.smallest).toBeLessThanOrEqual(freshCuts[index]!.smallest)
  }
})

test('an unreadable, foreign, stale or mismatched turn index, or one from older logic, is rebuilt, and a current one is kept', async () => {
  const log = generated(7, 400)
  const fresh = fakeHost(log)
  await extendTurnIndex(fresh.host, sessionId, { name, every: 40 })
  for (const damage of [
    (table: Map<number, unknown>) => table.set(0, 'not a head'),
    // Built by older logic.
    (table: Map<number, unknown>) =>
      table.set(0, { ...(table.get(0) as TurnIndexHead), logic: 0 }),
    // A head naming a checkpoint the row read doesn't match.
    (table: Map<number, unknown>) => {
      const head = table.get(0) as TurnIndexHead
      const last = head.checkpoints.at(-1)
      if (last === undefined) throw new Error('no checkpoint to damage')
      table.set(0, {
        ...head,
        checkpoints: [
          ...head.checkpoints.slice(0, -1),
          { ...last, position: last.position + 1 }
        ]
      })
    },
    (table: Map<number, unknown>) =>
      table.set((table.get(0) as TurnIndexHead).checkpoints.at(-1)?.row ?? 1, {
        garbled: true
      }),
    (table: Map<number, unknown>) =>
      table.set(0, {
        ...(table.get(0) as TurnIndexHead),
        segments: [{ incarnation: 'elsewhere', base: 0, last: 3 }]
      }),
    // A tail row that is not the head's end is ignored.
    (table: Map<number, unknown>) => table.set(-1, { garbled: true }),
    (table: Map<number, unknown>) => {
      const head = table.get(0) as TurnIndexHead
      table.set(0, {
        ...head,
        tail: { ...head.tail, position: head.position + 1 }
      })
    }
  ]) {
    const session = fakeHost(log)
    session.state.through = 100
    await extendTurnIndex(session.host, sessionId, { name, every: 40 })
    damage(session.table)
    session.state.through = log.length
    await extendTurnIndex(session.host, sessionId, { name, every: 40 })
    expect([...session.table.entries()].sort()).toEqual(
      [...fresh.table.entries()].sort()
    )
  }
  const writes = fresh.state.writes
  await extendTurnIndex(fresh.host, sessionId, { name, every: 40 })
  expect(fresh.state.writes).toBe(writes)
})

test('extension resumes from the tail and writes the same checkpoints as a fresh build', async () => {
  const log = generated(6, 400)
  const fresh = fakeHost(log)
  const built = await extendTurnIndex(fresh.host, sessionId, {
    name,
    every: 40
  })
  expect(built.tail).toEqual({
    row: -1,
    position: built.position,
    cursor: built.cursor
  })
  expect(built.checkpoints.some(row => row.row === built.tail.row)).toBe(false)
  expect(fresh.table.has(-1)).toBe(true)

  const grown = fakeHost(log)
  grown.state.through = Math.max(1, log.length - 5)
  await extendTurnIndex(grown.host, sessionId, { name, every: 40 })
  let pages = 0
  const counting = {
    ...grown.host,
    historyPages: ((
      view: Parameters<typeof grown.host.historyPages>[0],
      options?: Parameters<typeof grown.host.historyPages>[1]
    ) => {
      const inner = grown.host.historyPages(view, options)
      return (function* () {
        for (const page of inner) {
          pages++
          yield page
        }
      })()
    }) as typeof grown.host.historyPages
  }
  grown.state.through = log.length
  const extended = await extendTurnIndex(counting, sessionId, {
    name,
    every: 40
  })
  // Five new rows fit in one page. Resuming from the last spacing
  // checkpoint would re-read up to `every` entries, several pages.
  expect(pages).toBeLessThan(3)
  const rowsOf = (table: Map<number, unknown>) =>
    [...table.entries()]
      .filter(([id]) => id !== 0 && id !== -1)
      .sort(([a], [b]) => a - b)
  expect(rowsOf(grown.table)).toEqual(rowsOf(fresh.table))
  expect(extended.messages).toEqual(built.messages)
  expect(extended.checkpoints).toEqual(built.checkpoints)
  expect(extended.tail).toEqual(built.tail)
})
