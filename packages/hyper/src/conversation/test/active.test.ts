import { expect, test } from 'vitest'
import type { LogEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import { advancePointers, emptyPointers } from '../../host/active-pointers.js'
import type { ResumeHandle } from '../../providers/contract.js'
import { activeHandoff, activeStartInSteps } from '../active.js'
import { eventId } from '../history.js'
import { prepareTurns } from '../prepared-turns.js'
import { planRestore } from '../restore.js'
import { handoff, planSwitch } from '../switch.js'
import {
  extendTurnIndex,
  type TurnIndexHead,
  turnIndexSpacing
} from '../turn-index-cache.js'
import { wholeHandoff } from '../whole-handoff.js'
import { finishWork, sliceWork } from '../work.js'
import { entry, turns } from './history-fixture.js'
import { fakeHost, name, sessionId } from './turn-index-fake-host.js'
import { generated } from './turn-index-generator.js'

const end = '[End of the earlier conversation. The next message follows.]'
const note =
  '[Earlier turns left out: the harness had compacted the conversation]'

const finish = (
  id: string,
  turn: number | null,
  facts: Record<string, unknown> = {}
) =>
  entry(id, {
    type: 'compaction.finished',
    turnId: turn === null ? null : `vendor-${turn}`,
    attemptId: `attempt-${id}`,
    outcome: 'completed',
    message: null,
    ...facts
  })

/** `log` with `added` right after the start of turn `turn`. */
const inTurn = (log: readonly LogEntry[], turn: number, added: LogEntry) =>
  log.flatMap(item =>
    item.type === 'turn.started' && item.turnId === `vendor-${turn}`
      ? [item, added]
      : [item]
  )

const messages = (count: number) =>
  Array.from({ length: count }, (_, i) => `message ${i + 1}`)

const turnText = (turn: number) =>
  `T${turn} user: message ${turn}\n   agent: answer ${turn}`

/** A session with a published index, and how many rows are read from it. */
const session = async (log: readonly LogEntry[], every = 16) => {
  const fake = fakeHost(log)
  const read = { rows: 0 }
  const resumes = new Map<number, ResumeHandle>()
  const host = {
    ...fake.host,
    historySnapshot: (id: typeof sessionId) => ({
      ...fake.host.historySnapshot(id),
      epoch: undefined as never
    }),
    historyEpoch: () => undefined as never,
    *historyPages(...input: Parameters<typeof fake.host.historyPages>) {
      for (const page of fake.host.historyPages(...input)) {
        read.rows += page.length
        yield page.map(row => ({
          ...row,
          resume: resumes.get(row.cursor.entry)
        }))
      }
    },
    historyPagesTyped: async (_view: unknown, types: readonly string[]) =>
      (function* () {
        yield fake.rows.filter(
          row =>
            row.type === 'batch' &&
            row.batch.display.some(({ event }) => types.includes(event.type))
        )
      })()
  }
  turnIndexSpacing.every = every
  await extendTurnIndex(fake.host, sessionId, { name })
  const { readTurnIndexRow: _row, saveTurnIndex: _save, ...unindexed } = host
  return { host, unindexed: unindexed as typeof host, read, resumes, fake }
}

const options = { catalogue: async () => undefined, nameModel: name }
const target = { sessionId, provider: 'other' }

/** The default handoff, the same with an index and without one. */
const handedOver = async (
  log: readonly LogEntry[],
  input: Partial<Parameters<typeof handoff>[1]> = {}
) => {
  const { host, unindexed } = await session(log)
  const built = await handoff(host, { ...target, ...input }, options)
  expect(await handoff(unindexed, { ...target, ...input }, options)).toEqual(
    built
  )
  return built
}

test.each([
  [
    'claude',
    { trigger: 'auto', tokensBefore: 9, summary: 'What came before.' },
    'What came before.'
  ],
  ['codex', { tokensAfter: 3 }, undefined],
  ['grok', { tokensBefore: 9, tokensAfter: 3 }, undefined],
  ['cursor', { trigger: 'manual', summary: 'So far.' }, 'So far.'],
  ['cursor fallback', { fallback: true }, undefined]
])('a handoff begins at the turn of the latest compaction (%s)', async (_provider, facts, summary) => {
  const log = inTurn(
    inTurn(turns(messages(9)), 3, finish('early', 3, { summary: 'Older.' })),
    7,
    finish('late', 7, facts)
  )
  const built = await handedOver(log)
  expect(built.text).toBe(
    [
      '[Turns]',
      note,
      ...(summary === undefined ? [] : ['[Summary by the harness]', summary]),
      turnText(7),
      turnText(8),
      turnText(9),
      end
    ].join('\n')
  )
  expect(built.turns).toEqual({ first: 'T7', last: 'T9' })
  expect(built.included).toEqual(['T7', 'T8', 'T9'])
  expect(built.omitted).toEqual([])
})

test('a conversation that never compacted is handed over within the limits', async () => {
  const log = turns(messages(100))
  const built = await handedOver(log)
  expect(built.turns).toEqual({ first: 'T1', last: 'T100' })
  expect(built.included).toHaveLength(60)
  expect(built.omitted).toHaveLength(40)
  expect(built.text).not.toContain(note)
})

test.each([
  'failed',
  'cancelled',
  'interrupted'
])('a compaction that ended %s is no boundary', async outcome => {
  const log = inTurn(turns(messages(5)), 4, finish('c', 4, { outcome }))
  expect((await handedOver(log)).turns.first).toBe('T1')
})

test('the active turns have the limits, and all of history is there when asked', async () => {
  const log = inTurn(
    turns(messages(100)),
    11,
    finish('c', 11, { summary: 'Sum.' })
  )
  const active = await handedOver(log)
  expect(active.included).toHaveLength(60)
  expect(active.included[0]).toBe('T11')
  const whole = await handedOver(log, { limits: false })
  expect(whole.included).toHaveLength(90)
  const all = await handedOver(log, { history: 'all', limits: false })
  expect(all.included).toHaveLength(100)
  expect(all.turns.first).toBe('T1')
  expect(all.text).not.toContain(note)
  expect(all.text).toContain('[Summary by the harness]\nSum.')
  const sampled = await handedOver(log, { history: 'all' })
  expect(sampled.included).toHaveLength(60)
  expect(sampled.included[0]).toBe('T1')
})

test('a compaction asked for as a turn of its own, or saved after one ended, begins the handoff there', async () => {
  const requested = [
    ...turns(messages(2)),
    entry('e90', { type: 'turn.started', turnId: 'vendor-3' }),
    finish('c', 3, { summary: 'Asked for.' }),
    entry('e92', {
      type: 'turn.completed',
      turnId: 'vendor-3',
      outcome: 'completed'
    })
  ]
  const own = await handedOver(requested)
  expect(own.turns).toEqual({ first: 'T3', last: 'T3' })
  expect(own.text).toBe(
    ['[Turns]', note, '[Summary by the harness]', 'Asked for.', end].join('\n')
  )
  const between = await handedOver([...turns(messages(3)), finish('c', null)])
  expect(between.turns).toEqual({ first: 'T3', last: 'T3' })
})

const restored = (first: number, count: number) => {
  const ids = Array.from({ length: count }, (_, i) => TurnId.nth(first + i))
  return entry('restored', {
    type: 'session.restored',
    restorationId: 'restored',
    pivotTurn: ids[0],
    keptTurnIds: [],
    discardedTurns: { from: ids[0], to: ids.at(-1) },
    discardedTurnIds: ids,
    discardedEventIds: [],
    restoredMessageText: '',
    handoff: null,
    fromBindingId: 'root',
    toBindingId: 'next',
    nativePrefix: true
  })
}

const compacted = (first: number, last: number) => {
  const ids = Array.from({ length: last - first + 1 }, (_, i) =>
    TurnId.nth(first + i)
  )
  return entry('compacted', {
    type: 'session.compacted',
    compactionId: 'compacted',
    direction: 'up',
    pivotTurn: TurnId.nth(last + 1),
    collapsedTurns: { from: ids[0], to: ids.at(-1) },
    collapsedTurnIds: ids,
    collapsedEventIds: [],
    summary: "Hyper's summary.",
    composedText: '',
    handoff: '',
    userMessages: [],
    filesChanged: [],
    transcriptPath: null,
    fromBindingId: 'root',
    toBindingId: 'next',
    nativePrefix: false
  })
}

test("a restore or a summary that takes a compaction's turn away takes its boundary too", async () => {
  const log = inTurn(
    inTurn(turns(messages(9)), 3, finish('early', 3)),
    7,
    finish('late', 7)
  )
  expect((await handedOver([...log, restored(6, 4)])).turns).toEqual({
    first: 'T3',
    last: 'T5'
  })
  const summarized = await handedOver([...log, compacted(1, 8)])
  expect(summarized.text).toContain("Hyper's summary.")
  expect(summarized.text).not.toContain(note)
  expect(summarized.included).toEqual(['T9'])
  // One before a compaction that is still shown is behind it.
  const behind = await handedOver([...log, compacted(1, 4)])
  expect(behind.text).not.toContain("Hyper's summary.")
  expect(behind.text).toContain(note)
  expect(behind.turns.first).toBe('T7')
})

test('a restore writes the active turns before its point', () => {
  const log = inTurn(
    inTurn(turns(messages(9)), 3, finish('early', 3)),
    7,
    finish('late', 7)
  )
  const text = (turn: number) =>
    planRestore({ sessionId, at: { turnId: TurnId.nth(turn) } }, log, null)
      .handoff
  expect(text(6)).toBe(
    ['[Turns]', note, turnText(3), turnText(4), turnText(5), end].join('\n')
  )
  expect(text(9)).toBe(
    ['[Turns]', note, turnText(7), turnText(8), end].join('\n')
  )
  expect(text(3)).toBe(['[Turns]', turnText(1), turnText(2), end].join('\n'))
})

const switched = (id: string, from: string, to: string, seen: string) =>
  entry(id, {
    type: 'session.switched',
    from: {
      bindingId: `on-${from}`,
      provider: from,
      model: 'm',
      seenThrough: seen
    },
    to: {
      bindingId: `on-${to}`,
      provider: to,
      model: 'm',
      settings: {},
      resumed: false
    },
    mode: 'full',
    turns: { first: null, last: null },
    attachments: [],
    forkSummary: 'unsupported',
    handoff: ''
  })

test.each([
  ['before', 2, { first: 'T4', last: 'T8' }, false],
  ['after', 6, { first: 'T6', last: 'T8' }, true]
] as const)('a delta begins after what was seen or at a compaction %s it, whichever is later', async (_when, turn, expected, noted) => {
  const history = turns(messages(8))
  const log = inTurn(
    history.flatMap(item =>
      item.id === 'e30'
        ? [switched('s', 'fake', 'next', eventId('root', 'e23')), item]
        : [item]
    ),
    turn,
    finish('c', turn)
  )
  const { host, unindexed, resumes } = await session(log)
  // The row before the switch holds the conversation to go back to.
  resumes.set(
    log.findIndex(item => item.id === 's'),
    {
      vendorSessionId: 'left'
    } as unknown as ResumeHandle
  )
  const back = { sessionId, provider: 'fake' }
  const built = await handoff(host, back, options)
  expect(await handoff(unindexed, back, options)).toEqual(built)
  expect(built).toMatchObject({ mode: 'delta', turns: expected })
  expect(built.text.includes(note)).toBe(noted)
  expect(await planSwitch(host, back, options)).toMatchObject({
    mode: 'delta',
    fromTurn: expected.first,
    toTurn: expected.last
  })
})

test('what a handoff reads does not grow with the history before the compaction', async () => {
  const rows: number[] = []
  for (const before of [200, 2000]) {
    const { host, read } = await session(
      inTurn(turns(messages(before + 10)), before, finish('c', before)),
      64
    )
    read.rows = 0
    const built = await handoff(host, target, options)
    expect(built.included).toHaveLength(11)
    rows.push(read.rows)
  }
  expect(rows[0]).toBeLessThan(400)
  expect(rows[1]).toBeLessThan(400)
})

test('an index from before compactions were recorded is left to the background', async () => {
  const log = inTurn(turns(messages(9)), 7, finish('c', 7))
  const { host, fake } = await session(log)
  const { compactions, ...older } = fake.table.get(0) as TurnIndexHead
  expect(compactions).toEqual([{ at: 26, turn: 'T7' }])
  fake.table.set(0, older)
  const requested: string[] = []
  const requesting = {
    ...host,
    requestTurnIndex: (id: string) => {
      requested.push(id)
    }
  }
  const built = await handoff(requesting, target, options)
  expect(built.turns.first).toBe('T7')
  expect(requested).toEqual([sessionId])
  await extendTurnIndex(fake.host, sessionId, {
    name,
    repairRestoreIndex: true
  })
  expect((fake.table.get(0) as TurnIndexHead).compactions).toEqual(compactions)
})

test('the saved boundary is the one the whole log gives', async () => {
  let known = 0
  for (let seed = 1; seed <= 60; seed++) {
    const log = generated(seed, 300).flatMap((item, index) =>
      (index + seed) % 23 === 0
        ? [
            item,
            finish(
              `c${index}`,
              null,
              index % 3 === 0 ? { keptTurns: index % 2 } : {}
            )
          ]
        : [item]
    )
    const prepared = await prepareTurns(log, null, sliceWork())
    const start = finishWork(activeStartInSteps(log, prepared))
    const { compacted } = log.reduce(
      (pointers, item, at) => advancePointers(pointers, item, at + 1),
      emptyPointers(true)
    )
    const saved = compacted.at(-1)
    expect(saved?.turn, `seed ${seed}`).toBe(start?.turn)
    if (start === null) continue
    known++
    expect(saved?.by, `seed ${seed}`).toBe(log[start.at]?.id)
  }
  expect(known).toBeGreaterThan(20)
})

test('the text read from the index is the one read from the whole log', async () => {
  let bounded = 0
  for (let seed = 1; seed <= 60; seed++) {
    const log = generated(seed, 300).flatMap((item, index) =>
      (index + seed) % 37 === 0
        ? [
            item,
            finish(
              `c${index}`,
              null,
              index % 2 === 0 ? { summary: `compacted ${index}` } : {}
            )
          ]
        : [item]
    )
    const { host } = await session(log, 40)
    const view = host.historySnapshot(sessionId)
    const text = await activeHandoff(
      host,
      { view, check: () => undefined },
      { name }
    )
    if (text === undefined) continue
    bounded++
    expect(text, `seed ${seed}`).toBe(await wholeHandoff(host, view, name))
  }
  expect(bounded).toBeGreaterThan(20)
})
