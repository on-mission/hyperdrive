import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { expect, test } from 'vitest'
import type { LogEntry } from '../../events/schema.js'
import type { HistoryEntry } from '../../host/session-store.js'
import { activeParts, activeStartInSteps } from '../active.js'
import { formatHandoffInSteps } from '../format-handoff.js'
import { projectHistoryInPages } from '../history.js'
import { TurnIndex } from '../turn-index.js'
import { turnsFromEntriesInSteps } from '../turns.js'
import { wholeHandoff } from '../whole-handoff.js'
import { finishWork } from '../work.js'
import { entry } from './history-fixture.js'
import { fakeHost, name, sessionId } from './turn-index-fake-host.js'
import { generated } from './turn-index-generator.js'

type Host = Parameters<typeof wholeHandoff>[0]
type View = Parameters<typeof wholeHandoff>[1]

const hostFor = (log: readonly LogEntry[], typed: boolean) => {
  const { host, rows } = fakeHost(log)
  const reads: Host = {
    historyEpoch: () => 'epoch',
    historySnapshot: host.historySnapshot,
    historyPages: host.historyPages,
    historyPagesTyped: async (_view, types) =>
      typed
        ? (function* () {
            yield rows.filter(
              row =>
                row.type === 'batch' &&
                row.batch.display.some(({ event }) =>
                  types.includes(event.type)
                )
            )
          })()
        : undefined
  }
  return {
    host,
    reads,
    view: { ...host.historySnapshot(sessionId), epoch: 'epoch' }
  }
}

/** The generator's log, with the summaries and images it has none of. */
const logOf = (seed: number): LogEntry[] =>
  generated(seed).flatMap((item, index, log) => {
    if ((index + seed) % 17 === 0)
      return [
        item,
        entry(`h${index}`, {
          type: 'notice',
          helperId: 'helper-1',
          kind: index % 2 === 0 ? 'conversation-summary' : 'turn-summary',
          message: `helper so far ${index}`
        })
      ]
    if (item.type === 'message.user' && index % 5 === 0)
      return [{ ...item, images: [{ mediaType: 'image/png', path: '/a.png' }] }]
    if ((index + seed) % 41 === 0)
      return [
        item,
        entry(`c${index}`, {
          type: 'compaction.finished',
          turnId:
            log
              .slice(0, index + 1)
              .findLast(({ type }) => type === 'turn.started')?.turnId ?? null,
          attemptId: `attempt-${index}`,
          outcome: 'completed',
          message: null,
          summary: `compacted ${index}`
        })
      ]
    if ((index + seed) % 53 === 0)
      return [
        item,
        entry(`n${index}`, {
          type: 'notice',
          kind: 'conversation-summary',
          message: `so far ${index}`
        })
      ]
    return [item]
  })

/** The text written from the whole log at once. */
const fromWholeLog = async (host: ReturnType<typeof hostFor>['host']) => {
  const log = await projectHistoryInPages(host, sessionId)
  const parts = [
    ...turnsFromEntriesInSteps(
      log.entries,
      log.initialBindingId,
      log.definition,
      { sessionId, toolDetails: true },
      name
    )
  ].filter(part => part !== undefined)
  if (parts.length === 0) return undefined
  const index = TurnIndex.build(log.entries, log.initialBindingId)
  const positions = new Map(log.entries.map((entry, at) => [entry.id, at]))
  const start = finishWork(activeStartInSteps(log, { index, positions }))
  return finishWork(formatHandoffInSteps(activeParts(parts, start))).text
}

/** Starts sharing ids, late completions, and the harness's summaries of turns. */
const withRepeatedStarts = (log: readonly LogEntry[], seed: number) => {
  const starts: Extract<LogEntry, { type: 'turn.started' }>[] = []
  return log.flatMap((item, index): LogEntry[] => {
    if (item.type !== 'turn.started') return [item]
    const earlier = starts[(index * seed) % (starts.length + 1)]
    const start = earlier === undefined ? item : { ...item, id: earlier.id }
    starts.push(start)
    if ((index + seed) % 3 === 0 || earlier?.turnId === undefined)
      return [start]
    return [
      start,
      entry(`late${index}`, {
        type: 'turn.completed',
        turnId: earlier.turnId,
        outcome: 'completed'
      }),
      entry(`turn${index}`, {
        type: 'notice',
        kind: 'turn-summary',
        message: `turn summary ${index}`
      })
    ]
  })
}

test.each([
  'unique',
  'repeated',
  'repeated start'
])('with %s ids, the handoff read in two passes is the one written from the whole log', async ids => {
  for (let seed = 1; seed <= 150; seed++) {
    const log =
      ids === 'repeated start'
        ? withRepeatedStarts(logOf(seed), seed)
        : logOf(seed)
    if (ids === 'repeated')
      for (let index = seed % 7; index < log.length; index += 7)
        log[index] = {
          ...log[index]!,
          id: log[(index * seed) % (index + 1)]!.id
        }
    const { host, reads, view } = hostFor(log, seed % 2 === 0)
    expect(await wholeHandoff(reads, view, name), `seed ${seed}`).toBe(
      await fromWholeLog(host)
    )
  }
})

test('entries saved under one id each keep their own text', async () => {
  const { host, reads, view } = hostFor(
    [
      entry('e1', { type: 'message.user', text: 'first', steer: false }),
      entry('e2', { type: 'turn.started', turnId: 'v' }),
      entry('e1', {
        type: 'message.user',
        turnId: 'v',
        text: 'second',
        steer: true
      }),
      entry('e3', { type: 'text.completed', turnId: 'v', text: 'draft' }),
      entry('e3', { type: 'text.completed', turnId: 'v', text: 'final' }),
      entry('e4', { type: 'turn.completed', turnId: 'v', outcome: 'completed' })
    ],
    true
  )
  const text = await wholeHandoff(reads, view, name)
  expect(text).toBe(await fromWholeLog(host))
  expect(text).toContain('user: first')
  expect(text).toContain('user: second')
  expect(text).toContain('agent: final')
})

test('a turn summary after a late completion is kept when two starts share an id', async () => {
  const { host, reads, view } = hostFor(
    [
      entry('e1', { type: 'turn.started', turnId: 'v1' }),
      entry('e1', { type: 'turn.started', turnId: 'v2' }),
      entry('e2', {
        type: 'turn.completed',
        turnId: 'v1',
        outcome: 'completed'
      }),
      entry('e3', { type: 'notice', kind: 'turn-summary', message: 'so far' })
    ],
    true
  )
  const text = await wholeHandoff(reads, view, name)
  expect(text).toBe(await fromWholeLog(host))
  expect(text).toContain('[Summary by the harness]\nso far')
})

test("a helper's summary of its own work does not replace the conversation's", async () => {
  const summary = { type: 'notice', kind: 'conversation-summary' }
  const { host, reads, view } = hostFor(
    [
      entry('e1', { ...summary, message: 'main' }),
      entry('e2', { ...summary, helperId: 'helper-1', message: 'helper' })
    ],
    true
  )
  const text = await wholeHandoff(reads, view, name)
  expect(text).toBe(await fromWholeLog(host))
  expect(text).toContain('[Summary by the harness]\nmain')
})

test('history rewritten between the two passes is read again', async () => {
  const said = (last: string) => [
    entry('e1', { type: 'message.user', text: 'ask', steer: false }),
    entry('e2', { type: 'turn.started', turnId: 'v' }),
    entry('e3', { type: 'text.completed', turnId: 'v', text: 'before' }),
    entry('e4', { type: last, turnId: 'v', text: 'after' })
  ]
  // The rewrite makes the last row an answer: the first pass's outline still
  // names the one before it, which is there to be filled.
  const old = hostFor(said('reasoning.completed'), true)
  const next = hostFor(said('text.completed'), true)
  let current = old
  const snapshots: unknown[] = []
  const text = await wholeHandoff(
    {
      historyEpoch: () => (current === old ? 'epoch' : 'rewritten'),
      historySnapshot: (id, through) => {
        snapshots.push([id, through])
        return { ...current.view, epoch: 'rewritten' }
      },
      historyPages: (...input) => current.reads.historyPages(...input),
      historyPagesTyped: (...input) => {
        current = next
        return current.reads.historyPagesTyped(...input)
      }
    },
    old.view,
    name
  )
  expect(text).toBe(await fromWholeLog(next.host))
  expect(text).toContain('agent: after')
  expect(snapshots).toEqual([[sessionId, old.view.historyRevision]])
})

test('a long log is not held while its handoff is written', async () => {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  const turns = 300
  const megabyte = 1024 * 1024
  // Not repeat(), which shares one short string.
  const long = (letter: string) => Buffer.alloc(megabyte / 2, letter).toString()
  const { rows, host } = fakeHost([entry('e1', { type: 'turn.started' })])
  const row = rows[0]!
  if (row.type !== 'batch') throw new Error('The fixture row is not a batch.')
  let most = 0
  const page = (turn: number): HistoryEntry<never>[] => {
    const turnId = `vendor-${turn}`
    const events = [
      { type: 'message.user', text: `ask ${turn}`, steer: false },
      { type: 'turn.started', turnId },
      { type: 'text.completed', turnId, text: long('w') },
      {
        type: 'tool.started',
        turnId,
        toolCallId: 'a',
        name: 'shell',
        input: '{}',
        kind: 'command'
      },
      {
        type: 'tool.completed',
        turnId,
        toolCallId: 'a',
        status: 'completed',
        output: long('o')
      },
      { type: 'text.completed', turnId, text: `answer ${turn}` },
      { type: 'turn.completed', turnId, outcome: 'completed' }
    ]
    return [
      {
        ...row,
        cursor: { entry: turn, eventIndex: null },
        batch: {
          ...row.batch,
          display: events.map((event, index) => ({
            type: 'event',
            key: `${turn}/${index}`,
            event: { ...event, at: turn }
          }))
        }
      } as unknown as HistoryEntry<never>
    ]
  }
  gc()
  const before = process.memoryUsage().heapUsed
  const reads: Host = {
    historyEpoch: () => 'epoch',
    historySnapshot: host.historySnapshot,
    *historyPages(view, options) {
      for (
        let turn = (options?.after?.entry ?? 0) + 1;
        turn <= (view.through ?? turns);
        turn++
      ) {
        if (turn % 50 === 0) {
          gc()
          most = Math.max(most, process.memoryUsage().heapUsed - before)
        }
        yield page(turn)
      }
    },
    historyPagesTyped: async () => undefined
  }
  const view: View = {
    ...host.historySnapshot(sessionId),
    epoch: 'epoch'
  }
  const text = await wholeHandoff(reads, view, name)
  expect(text).toContain(` agent: answer ${turns}\n`)
  expect(text?.match(/^Result: /gm)).toHaveLength(10)
  expect(text).toContain('… [523,788 characters truncated]')
  // The log is about 300 MB.
  expect(most).toBeLessThan(20 * megabyte)
})
