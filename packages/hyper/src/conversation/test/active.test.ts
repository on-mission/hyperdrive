import { serialize } from 'node:v8'
import { expect, test, vi } from 'vitest'
import type { LogEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import { advancePointers, emptyPointers } from '../../host/active-pointers.js'
import type { ResumeHandle } from '../../providers/contract.js'
import { activeHandoff, activeStartInSteps } from '../active.js'
import {
  activeCheckpoint,
  maxActiveCheckpointBytes
} from '../active-checkpoint.js'
import { eventId, projectHistoryInPages } from '../history.js'
import { prepareTurns } from '../prepared-turns.js'
import { planRestore } from '../restore.js'
import { handoff, planSwitch } from '../switch.js'
import {
  extendTurnIndex,
  type TurnIndexCheckpointRow,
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

test('active tool handoffs use the same rows and history all keeps the tool cap', async () => {
  const withCalls = (old: number) => {
    const count = old + 2
    let log = inTurn(
      turns(messages(count)),
      old + 1,
      finish('active-tool-mark', old + 1)
    )
    for (let turn = count; turn > 0; turn--) {
      for (const tool of [
        entry(`tool-end-${turn}`, {
          type: 'tool.completed',
          turnId: `vendor-${turn}`,
          toolCallId: `call-${turn}`,
          status: 'completed',
          output: `result-${turn}`
        }),
        entry(`tool-start-${turn}`, {
          type: 'tool.started',
          turnId: `vendor-${turn}`,
          toolCallId: `call-${turn}`,
          name: `tool-${turn}`,
          kind: 'command',
          input: `args-${turn}`
        })
      ])
        log = inTurn(log, turn, tool)
    }
    return log
  }
  const short = await session(withCalls(16))
  const long = await session(withCalls(144))
  const shortText = (await handoff(short.host, target, options)).text
  const longText = (await handoff(long.host, target, options)).text
  expect(long.read.rows).toBeLessThanOrEqual(short.read.rows + 16)
  expect(shortText).toContain('Recent tool calls')
  expect(longText).toContain(
    'tool-146\nArguments: args-146\nResult: result-146'
  )
  expect(longText).not.toContain('tool-144\n')
  const all = await handoff(short.host, { ...target, history: 'all' }, options)
  expect(all.text.match(/^Arguments: /gm)).toHaveLength(10)
  const unlimited = await handoff(
    short.host,
    { ...target, history: 'all', limits: false },
    options
  )
  expect(unlimited.text.match(/^Arguments: /gm)).toHaveLength(18)
})

test('manager handoffs yield inside large Unicode answers and structured tool results', async () => {
  const large = '😀'.repeat(2 * 1024 * 1024)
  let now = performance.now()
  const ticks = async (answer: string, result: string) => {
    const log = inTurn(
      inTurn(
        turns(messages(2)).map(item =>
          item.type === 'text.completed' && item.turnId === 'vendor-2'
            ? { ...item, text: answer }
            : item
        ),
        2,
        entry('large-tool-end', {
          type: 'tool.completed',
          turnId: 'vendor-2',
          toolCallId: 'large-tool',
          status: 'completed',
          output: '',
          structured: { text: result }
        })
      ),
      2,
      entry('large-tool-start', {
        type: 'tool.started',
        turnId: 'vendor-2',
        toolCallId: 'large-tool',
        name: 'inspect',
        kind: 'command',
        input: '{}'
      })
    )
    const { host } = await session(log)
    // Force each completed work slice onto the event loop without a
    // machine-dependent threshold for how long a slice takes.
    now = Math.max(now, performance.now())
    const time = vi.spyOn(performance, 'now').mockImplementation(() => {
      now += 20
      return now
    })
    const immediate = vi.spyOn(globalThis, 'setImmediate')
    try {
      const { text } = await handoff(host, target, options)
      return { turns: immediate.mock.calls.length, text }
    } finally {
      immediate.mockRestore()
      time.mockRestore()
    }
  }
  const small = await ticks('short', 'short')
  const answer = await ticks(large, 'short')
  const result = await ticks('short', large)
  expect(answer.turns).toBeGreaterThanOrEqual(small.turns + 4)
  expect(result.turns).toBeGreaterThanOrEqual(small.turns + 4)
  expect(answer.text).toContain('… [2,094,152 characters truncated]')
  expect(result.text).toContain('… [2,096,663 characters truncated]')
})

test.each([
  [
    'claude',
    { trigger: 'auto', tokensBefore: 9, summary: 'What came before.' },
    'What came before.'
  ],
  ['codex', { tokensAfter: 3 }, undefined],
  ['grok', { tokensBefore: 9, tokensAfter: 3 }, undefined],
  ['cursor', { trigger: 'manual', summary: 'So far.' }, 'So far.']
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

test('of several compactions in one turn, only what the harness said from the last one on is written', async () => {
  const said = (id: string, message: string) =>
    entry(id, { type: 'notice', kind: 'conversation-summary', message })
  const during = (...added: LogEntry[]) =>
    added.reduceRight((log, item) => inTurn(log, 5, item), turns(messages(6)))
  const written = (...summary: string[]) =>
    [
      '[Turns]',
      note,
      ...summary.flatMap(text => ['[Summary by the harness]', text]),
      turnText(5),
      turnText(6),
      end
    ].join('\n')
  const first = finish('c1', 5, { summary: 'b.txt: not yet.' })
  const second = finish('c2', 5, { summary: 'b.txt: not yet, still.' })
  const last = finish('c3', 5, { summary: 'b.txt: done.' })
  const both = async (log: readonly LogEntry[]) => {
    const { text } = await handedOver(log)
    const { host } = await session(log)
    const view = host.historySnapshot(sessionId)
    expect(await wholeHandoff(host, view, name)).toBe(text)
    return text
  }
  expect(await both(during(first, last))).toBe(written('b.txt: done.'))
  expect(await both(during(first, said('n', 'Older.'), second, last))).toBe(
    written('b.txt: done.')
  )
  // The last one gave no summary: what an earlier one said is out of date.
  expect(await both(during(first, finish('c3', 5)))).toBe(written())
  const after = await both(during(first, last, said('n', 'Newer.')))
  expect(after).toContain('b.txt: done.')
  expect(after).toContain('Newer.')
  expect(after).not.toContain('not yet')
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
  ['that failed', 5, { outcome: 'failed' }],
  ['that was cancelled', 5, { outcome: 'cancelled' }],
  ['cut off', 5, { outcome: 'interrupted' }],
  ['the harness never reported', 5, { unreported: true }],
  ['that kept a trimmed copy instead', 5, { fallback: true }],
  ['with a kept turn it cannot name', 5, { keptTurns: null }],
  ['of a turn the log does not have', 99, {}],
  ['of no turn while one runs', null, {}],
  ['of a helper', 5, { helperId: 'h' }]
])('a compaction %s leaves the one before', async (_what, turn, facts) => {
  const log = inTurn(
    inTurn(turns(messages(6)), 2, finish('early', 2)),
    5,
    finish('late', turn, facts)
  )
  expect((await handedOver(log)).turns.first).toBe('T2')
})

test('a compaction said to have ended after the next turn began belongs to its own turn', async () => {
  const log = inTurn(turns(messages(6)), 5, finish('late', 4))
  expect((await handedOver(log)).turns.first).toBe('T4')
  // The turn it was said in is gone, and with it what was said.
  expect((await handedOver([...log, restored(5, 2)])).turns.first).toBe('T1')
})

test('a turn the harness kept is a boundary only while the compaction is shown', async () => {
  const log = inTurn(
    inTurn(turns(messages(8)), 2, finish('early', 2)),
    6,
    finish('late', 6, { keptTurns: 2 })
  )
  const first = async (...added: LogEntry[]) =>
    (await handedOver([...log, ...added])).turns.first
  expect(await first()).toBe('T4')
  // Between the turn it kept and the one it happened in.
  expect(await first(restored(6, 3))).toBe('T2')
  expect(await first(restored(5, 4))).toBe('T2')
  expect(await first(restored(7, 2))).toBe('T4')
  const text = planRestore(
    { sessionId, at: { turnId: TurnId.nth(6) } },
    log,
    null
  ).handoff
  expect(text).toBe(
    ['[Turns]', note, ...[2, 3, 4, 5].map(turnText), end].join('\n')
  )
})

test('no turn from before a switch is one the harness there compacted in', async () => {
  const moved = [
    ...turns(messages(4)),
    switched('s', 'fake', 'next', 'e43'),
    finish('c', 4)
  ]
  expect((await handedOver(moved)).turns.first).toBe('T1')
  expect((await handedOver([...moved, finish('d', null)])).turns.first).toBe(
    'T1'
  )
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
    keptTurnIds: Array.from({ length: first - 1 }, (_, i) => TurnId.nth(i + 1)),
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

test('an index that does not say what it covers is left to the background', async () => {
  const log = inTurn(turns(messages(30)), 27, finish('c', 27))
  const { host, fake, read } = await session(log)
  const indexed = fake.table.get(-2)
  fake.table.delete(-2)
  const requested: string[] = []
  const requesting = {
    ...host,
    requestTurnIndex: (id: string) => {
      requested.push(id)
    }
  }
  const built = await handoff(requesting, target, options)
  expect(built.turns.first).toBe('T27')
  expect(requested).toEqual([sessionId])
  // Nothing says its checkpoints have settings: it is built again.
  const head = fake.table.get(0) as TurnIndexHead
  expect(head.checkpoints.length).toBeGreaterThan(1)
  await extendTurnIndex(fake.host, sessionId, { name })
  expect(fake.table.has(-2)).toBe(false)
  await extendTurnIndex(fake.host, sessionId, {
    name,
    repairRestoreIndex: true
  })
  expect(fake.table.get(-2)).toEqual(indexed)
  read.rows = 0
  expect(await handoff(requesting, target, options)).toEqual(built)
  expect(read.rows).toBeLessThan(log.length)
  expect(requested).toHaveLength(1)
})

test('a read to the end looks up one checkpoint, and folds nothing when the index has none that near', async () => {
  const log = inTurn(turns(messages(60)), 55, finish('c', 55))
  const { host, fake, read } = await session(log)
  const looked: number[] = []
  const requested: (number | undefined)[] = []
  const watched = {
    ...host,
    readTurnIndexRow: (id: typeof sessionId, row: number) => {
      looked.push(row)
      return host.readTurnIndexRow(id, row)
    },
    requestTurnIndex: (
      _id: string,
      _rebuild?: boolean,
      checkpoint?: number
    ) => {
      requested.push(checkpoint)
    }
  }
  const at = {
    view: host.historySnapshot(sessionId),
    check: () => undefined
  }
  const text = await activeHandoff(watched, at, { name })
  expect(text).toBeDefined()
  const [covered, nearest, ...more] = looked
  expect([covered, more]).toEqual([-2, []])
  // The row that says so names no checkpoint: it is the same size for any log.
  expect(fake.table.get(-2)).not.toHaveProperty('checkpoints')
  // Its row is gone, or can't be read: the repair it asks for writes it again.
  for (const damage of [
    () => fake.table.delete(nearest!),
    () => fake.table.set(nearest!, 'damaged')
  ]) {
    damage()
    requested.length = 0
    read.rows = 0
    expect(await activeHandoff(watched, at, { name })).toBeUndefined()
    expect(read.rows).toBe(0)
    expect(requested).toEqual([-2 - nearest!])
    const repaired: number[] = []
    await extendTurnIndex(
      {
        ...fake.host,
        readTurnIndexRow: (id: typeof sessionId, row: number) => {
          repaired.push(row)
          return fake.host.readTurnIndexRow(id, row)
        }
      },
      sessionId,
      { name, repairRestoreIndex: true, checkpoint: requested[0] }
    )
    // Of the small ones, only that one is looked at.
    expect(repaired.filter(row => row < -2)).toEqual([nearest])
    read.rows = 0
    expect(await activeHandoff(watched, at, { name })).toBe(text)
    expect(read.rows).toBeLessThan(40)
    expect(requested).toHaveLength(1)
  }
})

/** `count` finished turns of batched prompts that used tools and asked, then two more, the harness having compacted in the first. */
const longPrefix = (
  count: number,
  { late, batched = 2 }: { late?: LogEntry; batched?: number } = {}
) => {
  let next = 0
  const id = () => `e${next++}`
  const turn = (n: number, ...during: LogEntry[]) => {
    const at = { turnId: `vendor-${n}` }
    const parts = n === count - 2 ? batched : 2
    return [
      entry(id(), { type: 'turn.started', ...at }),
      ...Array.from({ length: parts }, (_, part) =>
        entry(id(), {
          type: 'message.user',
          messageId: `m${n}-${part}`,
          batchId: `batch-${n}`,
          text: `message ${n}-${part}`,
          steer: false,
          ...at
        })
      ),
      entry(id(), {
        type: 'approval.requested',
        approvalId: `ask-${n}`,
        subject: { kind: 'other', title: 'delete' },
        choices: [],
        ...at
      }),
      ...during,
      entry(id(), { type: 'turn.completed', outcome: 'completed', ...at })
    ]
  }
  return [
    ...Array.from({ length: count }, (_, i) => turn(i + 1)).flat(),
    ...turn(count + 1, finish('c', count + 1, { summary: 'So far.' })),
    ...turn(count + 2, ...(late === undefined ? [] : [late]))
  ]
}

test('what a read of the active turns starts from is the same size after any number of turns', async () => {
  const read = async (count: number) => {
    const { host, fake } = await session(longPrefix(count))
    const view = host.historySnapshot(sessionId)
    const at = { view, check: () => undefined }
    const text = await activeHandoff(host, at, { name })
    expect(text).toBe(await wholeHandoff(host, view, name))
    const bytes = (row: number) =>
      JSON.stringify(fake.table.get(row), (_key, value) =>
        value instanceof Map || value instanceof Set ? [...value] : value
      ).length
    const nearest = Math.floor((view.compactions.at(-1)!.row - 1) / 16)
    return { full: bytes(nearest), small: bytes(-2 - nearest) }
  }
  const few = await read(40)
  const many = await read(1200)
  expect(many.full).toBeGreaterThan(20 * few.full)
  // Longer ids and numbers only.
  expect(many.small).toBeLessThan(1.1 * few.small)
})

test('one long turn of many messages before the active ones: past the limit nothing of it is loaded', async () => {
  const read = async (batched: number) => {
    const log = longPrefix(20, { batched })
    const { host, fake, read } = await session(log)
    const requested: string[] = []
    const requesting = {
      ...host,
      requestTurnIndex: (id: string) => {
        requested.push(id)
      }
    }
    const view = host.historySnapshot(sessionId)
    const text = await activeHandoff(
      requesting,
      { view, check: () => undefined },
      { name }
    )
    const rows = read.rows
    await handedOver(log)
    const nearest = Math.floor((view.compactions.at(-1)!.row - 1) / 16)
    const bytes = serialize(fake.table.get(-2 - nearest)).byteLength
    return { text, bytes, requested, rows }
  }
  const under = await read(100)
  expect(under.text).toBeDefined()
  expect(under.bytes).toBeLessThan(maxActiveCheckpointBytes)
  const over = await read(5000)
  expect(over.text).toBeUndefined()
  expect(over.bytes).toBeLessThan(200)
  // Nothing to repair, and nothing folded to find out.
  expect(over.requested).toEqual([])
  expect(over.rows).toBe(0)
})

test('settings with a long prompt are part of the checkpoint, and one past the limit is never encoded', async () => {
  const { fake } = await session(turns(messages(8)))
  const row = fake.table.get(1) as TurnIndexCheckpointRow
  const small = (length: number, extra = {}) =>
    activeCheckpoint(row, {
      incarnation: 'root',
      settings: { appendSystemPrompt: 'p'.repeat(length), ...extra }
    })
  expect(small(40 * 1024)).not.toHaveProperty('oversized')
  expect(small(maxActiveCheckpointBytes)).toHaveProperty('oversized', true)
  // Encoding a function throws, so nothing after the prompt was reached.
  const unencodable = { probe: () => undefined } as never
  expect(() => small(1, unencodable)).toThrow()
  expect(small(4 * 1024 * 1024, unencodable)).toEqual({
    position: row.position,
    cursor: row.cursor,
    oversized: true
  })
})

test.each([
  [
    'message',
    { type: 'message.resolved', messageId: 'm3-0', outcome: 'delivered' }
  ],
  ['turn', { type: 'text.completed', turnId: 'vendor-3', text: 'late' }]
])('something late about a %s the small checkpoint left out sends the read to the whole log', async (_what, body) => {
  const log = longPrefix(60, { late: entry('late', body) })
  const { host } = await session(log)
  const at = { view: host.historySnapshot(sessionId), check: () => undefined }
  expect(await activeHandoff(host, at, { name })).toBeUndefined()
  expect((await handedOver(log)).turns.first).toBe('T61')
})

test('an old Grok completion counts only with what Grok itself said', async () => {
  const asked = { trigger: 'manual', commandId: 'k' }
  const first = async (provider: string, facts: Record<string, unknown>) => {
    const log = inTurn(
      inTurn(turns(messages(6)), 2, finish('early', 2, { tokensBefore: 1 })),
      5,
      finish('late', 5, facts)
    )
    const { fake, unindexed } = await session(log)
    for (const row of fake.rows)
      row.definition = { ...row.definition, providerId: provider as never }
    // It is read back as it was saved.
    const { entries } = await projectHistoryInPages(unindexed, sessionId)
    for (const item of entries) expect(item).not.toHaveProperty('unreported')
    return (await handoff(unindexed, target, options)).turns.first
  }
  expect(await first('grok-cli', asked)).toBe('T2')
  expect(await first('grok-cli', { ...asked, tokensAfter: 3 })).toBe('T5')
  expect(await first('grok-cli', {})).toBe('T5')
  expect(await first('codex', asked)).toBe('T5')
})

/** `log` with the harness's compactions, in the turn it says each is in. */
const compacting = (
  log: readonly LogEntry[],
  facts: (index: number) => Record<string, unknown> | undefined
) => {
  let turn: string | null = null
  return log.flatMap((item, index) => {
    if (item.type === 'turn.started') turn = item.turnId ?? null
    const added = facts(index)
    if (added === undefined) return [item]
    const finished = finish(`c${index}`, null, { ...added, turnId: turn })
    return [item, finished]
  })
}

test('the saved boundary is the one the whole log gives', async () => {
  let known = 0
  for (let seed = 1; seed <= 60; seed++) {
    const log = compacting(generated(seed, 300), index =>
      (index + seed) % 23 === 0
        ? index % 3 === 0
          ? { keptTurns: index % 2 }
          : {}
        : undefined
    )
    const prepared = await prepareTurns(log, null, sliceWork())
    const start = finishWork(
      activeStartInSteps({ entries: log, unconfirmed: new Set() }, prepared)
    )
    const { compacted } = log.reduce(
      (pointers, item, at) =>
        advancePointers(pointers, item, at + 1, new Set()),
      emptyPointers(0)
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
  let cut = 0
  for (let seed = 1; seed <= 240; seed++) {
    const log = compacting(
      generated(seed, 300, seed % 4 === 0 ? Infinity : 3),
      index =>
        (index + seed) % 37 === 0
          ? index % 2 === 0
            ? { summary: `compacted ${index}` }
            : {}
          : undefined
    )
    const saved = log.map(item => {
      const ids = (events: readonly string[]) =>
        events.map(id => eventId('root', id))
      if (item.type === 'session.compacted')
        return { ...item, collapsedEventIds: ids(item.collapsedEventIds) }
      if (item.type === 'session.restored')
        return { ...item, discardedEventIds: ids(item.discardedEventIds) }
      return item
    })
    const { host } = await session(saved, 40)
    const view = host.historySnapshot(sessionId)
    const at = { view, check: () => undefined }
    const text = await activeHandoff(host, at, { name })
    if (text === undefined) continue
    bounded++
    expect(text, `seed ${seed}`).toBe(await wholeHandoff(host, view, name))
    // And before a restore's point.
    const { visibleTurns } = await prepareTurns(log, null, sliceWork())
    const last = visibleTurns.findLast(
      item => item.kind === 'turn' && item.turn.completed !== null
    )
    if (last?.kind !== 'turn') continue
    const above = last.turn.id
    const before = await activeHandoff(host, at, { name, above })
    if (before === undefined) continue
    cut++
    expect(before, `seed ${seed}, before ${above}`).toBe(
      planRestore({ sessionId, at: { turnId: above } }, log, null).handoff
    )
  }
  expect(bounded).toBeGreaterThan(30)
  expect(cut).toBeGreaterThan(10)
})
