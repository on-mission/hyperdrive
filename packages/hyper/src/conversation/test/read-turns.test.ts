import { expect, test } from 'vitest'
import { unreadModelName } from '../../events/model-name.js'
import type { LogEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import { withPages } from '../../test/paged-history.js'
import { readConversation } from '../index.js'
import { planRestore } from '../restore.js'
import { TurnIndex } from '../turn-index.js'
import { conversationPartSchema, readTurns } from '../turns.js'
import { entry, lateDecision, turns } from './history-fixture.js'
import { planSummary } from './plan-summary.js'

const hostFor = (history: LogEntry[]) => {
  const definition = {
    incarnation: 'binding',
    providerId: 'fake',
    settings: { model: 'm' }
  }
  const entries = history.map((change, i) => ({
    type: 'change',
    cursor: { entry: i + 1, eventIndex: null },
    incarnation: 'binding',
    definition,
    change
  }))
  return withPages({
    readHistory: () => ({
      definition,
      entries,
      historyRevision: entries.length
    })
  }) as never
}
const read = async (
  history: LogEntry[],
  options: Record<string, unknown> = {}
) => {
  const parts = []
  for await (const part of readTurns(
    hostFor(history),
    { sessionId: 'session-1', ...options },
    (_provider, model) => unreadModelName(model)
  ))
    parts.push(part)
  return parts
}

test('walks every message and answer once and includes waiting messages', async () => {
  const history = turns(['one', 'two'])
  history.push(
    entry('waiting', {
      type: 'message.user',
      messageId: 'pending',
      text: 'pending',
      steer: false
    })
  )
  const parts = await read(history)
  expect(parts).toMatchObject([
    {
      kind: 'turn',
      id: 'T1',
      messages: [{ text: 'one' }],
      answers: [{ text: 'answer 1' }],
      outcome: 'completed'
    },
    {
      kind: 'turn',
      id: 'T2',
      messages: [{ text: 'two' }],
      answers: [{ text: 'answer 2' }]
    },
    { kind: 'between', items: [{ kind: 'message', text: 'pending' }] }
  ])
})

test('above excludes and below includes the named turn', async () => {
  const history = turns(['one', 'two', 'three'])
  expect(
    (await read(history, { above: { messageId: 'message-2' } })).map(
      part => part.kind === 'turn' && part.id
    )
  ).toEqual(['T1'])
  expect(
    (await read(history, { below: { messageId: 'message-2' } })).map(
      part => part.kind === 'turn' && part.id
    )
  ).toEqual(['T2', 'T3'])
})

test('after a request includes the new decision with its earlier request as context', async () => {
  const history = lateDecision()
  const parts = await read(history, { after: 'e40' })
  const first = parts.find(part => part.kind === 'turn' && part.id === 'T1')
  expect(first).toMatchObject({
    kind: 'turn',
    continued: true,
    first: null,
    requests: [
      {
        request: { id: 'e40' },
        decision: { id: 'e41', outcome: 'approved' }
      }
    ]
  })
})

test('after a completed turn returns batch messages appended to that turn', async () => {
  const history = [
    entry('start', { type: 'turn.started', turnId: 'vendor-turn' }),
    entry('end', {
      type: 'turn.completed',
      turnId: 'vendor-turn',
      outcome: 'completed'
    }),
    ...['one', 'two'].map(text =>
      entry(`row-${text}`, {
        type: 'message.user',
        batchId: 'batch',
        messageId: text,
        text,
        turnId: 'vendor-turn',
        steer: false
      })
    )
  ]
  expect(await read(history, { after: 'end' })).toMatchObject([
    {
      kind: 'turn',
      id: 'T1',
      continued: true,
      throughEntryId: 'row-two',
      messages: [{ text: 'one' }, { text: 'two' }],
      first: { text: 'one' }
    }
  ])
  expect(await read(history, { after: 'row-two' })).toEqual([])
})

test('after a between-turn cursor returns batch members rebound by later delivery', async () => {
  const history = [
    entry('start', { type: 'turn.started', turnId: 'vendor-turn' }),
    entry('end', {
      type: 'turn.completed',
      turnId: 'vendor-turn',
      outcome: 'completed'
    }),
    ...['one', 'two'].map(text =>
      entry(text, {
        type: 'message.user',
        batchId: 'batch',
        messageId: text,
        text,
        steer: false,
        unconfirmed: true
      })
    )
  ]
  const before = await read(history)
  expect(before.at(-1)).toMatchObject({
    kind: 'between',
    throughEntryId: 'two',
    items: [
      { id: 'one', turnId: null },
      { id: 'two', turnId: null }
    ]
  })
  for (const messageId of ['one', 'two'])
    history.push(
      entry(`delivered-${messageId}`, {
        type: 'message.resolved',
        messageId,
        outcome: 'delivered',
        turnId: 'vendor-turn'
      })
    )

  expect(
    await read(history, { after: before.at(-1)?.throughEntryId })
  ).toMatchObject([
    {
      kind: 'turn',
      id: 'T1',
      continued: true,
      throughEntryId: 'delivered-two',
      messages: [{ id: 'one' }, { id: 'two' }]
    }
  ])
  expect(await read(history, { after: 'delivered-two' })).toEqual([])
  expect(await read(history)).toMatchObject([
    {
      kind: 'turn',
      id: 'T1',
      throughEntryId: 'delivered-two',
      messages: [{ id: 'one' }, { id: 'two' }]
    }
  ])
})

test('turn summaries attach to their turn and conversation summaries stand between turns', async () => {
  const history = turns(['one', 'two'])
  const second = history.findIndex(
    item => item.type === 'turn.started' && item.turnId === 'vendor-2'
  )
  history.splice(
    second,
    0,
    entry('turn-summary', {
      type: 'notice',
      turnId: 'vendor-1',
      kind: 'turn-summary',
      message: 'turn recap'
    }),
    entry('conversation-summary', {
      type: 'notice',
      kind: 'conversation-summary',
      message: 'history recap'
    })
  )
  const parts = await read(history)
  expect(parts).toMatchObject([
    { kind: 'turn', id: 'T1', harnessSummary: 'turn recap' },
    { kind: 'harness-summary', text: 'history recap' },
    { kind: 'turn', id: 'T2' }
  ])
})

test('a Hyper summary occupies the original place and original expands its turns', async () => {
  const history = turns(['one', 'two', 'three'])
  const plan = planSummary(
    { sessionId: 'session-1', direction: 'up', at: { turnId: TurnId.nth(3) } },
    history,
    'binding'
  )
  history.push(
    entry('summary', {
      type: 'session.compacted',
      compactionId: 'first',
      direction: 'up',
      pivotTurn: 'T3',
      collapsedTurns: plan.slice.collapsedTurns,
      collapsedTurnIds: plan.slice.collapsedTurnIds,
      collapsedEventIds: plan.collapsedEventIds,
      summary: 'recap',
      composedText: 'recap',
      handoff: 'recap',
      userMessages: plan.userMessages,
      filesChanged: [],
      transcriptPath: null,
      fromBindingId: 'binding',
      toBindingId: 'next',
      nativePrefix: false
    })
  )
  const parts = await read(history)
  expect(parts).toMatchObject([
    { kind: 'summary', replaces: ['T1', 'T2'], text: 'recap' },
    { kind: 'turn', id: 'T3' }
  ])
  expect(
    (await read(history, { original: true })).map(
      part => part.kind === 'turn' && part.id
    )
  ).toEqual(['T1', 'T2', 'T3'])
  expect(
    (await read(history, { above: { messageId: 'message-3' } })).map(
      part => part.kind
    )
  ).toEqual(['summary'])
})

const summarized = (direction: 'up' | 'down' = 'up', at = 3) => {
  const history = turns(['one', 'two', 'three', 'four'])
  const plan = planSummary(
    { sessionId: 'session-1', direction, at: { turnId: TurnId.nth(at) } },
    history,
    'binding'
  )
  history.push(
    entry('summary', {
      type: 'session.compacted',
      compactionId: 'first',
      direction,
      pivotTurn: TurnId.nth(at),
      collapsedTurns: plan.slice.collapsedTurns,
      collapsedTurnIds: plan.slice.collapsedTurnIds,
      collapsedEventIds: plan.collapsedEventIds,
      summary: 'recap',
      composedText: 'recap',
      handoff: 'recap',
      userMessages: plan.userMessages,
      filesChanged: [],
      transcriptPath: null,
      fromBindingId: 'binding',
      toBindingId: 'next',
      nativePrefix: false
    })
  )
  return history
}
// A turnless message at the start, one between T1 and T2, and one at the end.
const withTurnless = () => {
  const history = turns(['one', 'two', 'three'])
  const turnless = (id: string) =>
    entry(id, {
      type: 'message.user',
      messageId: id,
      text: id,
      steer: true,
      turnId: 'unreported'
    })
  history.splice(2, 0, turnless('between-1'))
  history.push(turnless('trailing'))
  return history
}

test('fromTurn and toTurn take exactly the turns and turnless items readConversation takes', async () => {
  expect(
    (await read(withTurnless())).map(part =>
      part.kind === 'turn' ? part.id : part.kind
    )
  ).toEqual(['T1', 'between', 'T2', 'T3', 'between'])
  // A summary after a visible turn: its first replaced message comes before its turn's start.
  const down = summarized('down', 2)
  expect(
    (await read(down)).map(part => (part.kind === 'turn' ? part.id : part.kind))
  ).toEqual(['T1', 'summary'])
  for (const history of [withTurnless(), summarized(), down, lateDecision()]) {
    const host = hostFor(history)
    const whole = await readConversation(host, { sessionId: 'session-1' })
    const ids = whole.turns.map(turn => turn.id)
    for (const from of [undefined, ...ids])
      for (const to of [undefined, ...ids]) {
        const range = {
          ...(from === undefined ? {} : { fromTurn: from }),
          ...(to === undefined ? {} : { toTurn: to })
        }
        const expected = await readConversation(host, {
          sessionId: 'session-1',
          ...range
        })
        const parts = await read(history, range)
        expect(
          parts.flatMap(part =>
            part.kind === 'turn'
              ? [part.id]
              : part.kind === 'summary'
                ? [part.replaces[0]]
                : []
          )
        ).toEqual(expected.turns.map(turn => turn.id))
        expect(
          parts.flatMap(part =>
            part.kind === 'between'
              ? part.items
                  .filter(item => item.kind === 'message')
                  .map(item => item.id)
              : []
          )
        ).toEqual(
          expected.items
            .filter(item => item.kind === 'message' && item.turnId === null)
            .map(item => item.id)
        )
      }
  }
})

test('with original, fromTurn and toTurn name the turns a summary replaced', async () => {
  const history = summarized()
  const T = (n: number) => TurnId.nth(n)
  const ids = (parts: Awaited<ReturnType<typeof read>>) =>
    parts.map(part => (part.kind === 'turn' ? part.id : part.kind))
  expect(
    ids(await read(history, { original: true, fromTurn: T(2), toTurn: T(3) }))
  ).toEqual([T(2), T(3)])
  expect(
    ids(await read(history, { original: true, fromTurn: T(1), toTurn: T(1) }))
  ).toEqual([T(1)])
  // Without original, a summarized turn is named by the turn its range starts from.
  expect(ids(await read(history, { fromTurn: T(1), toTurn: T(1) }))).toEqual([
    'summary'
  ])
  await expect(read(history, { fromTurn: T(2) })).rejects.toThrow(
    'The requested turn is outside this conversation.'
  )
  await expect(read(history, { fromTurn: T(3), after: 'e1' })).rejects.toThrow(
    'A turn range goes without above, below, or after.'
  )
})

test('an aborted read ends with a cancellation, never an empty success', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(
    read(turns(['one', 'two']), { signal: controller.signal })
  ).rejects.toThrow('The reader left.')
})

test('a turnless message saved during work follows the running turn', async () => {
  const history = turns(['one', 'two'])
  history.splice(
    2,
    0,
    entry('unassigned', {
      type: 'message.user',
      messageId: 'unassigned',
      text: 'waiting',
      steer: true,
      turnId: 'unreported'
    })
  )
  expect(
    (await read(history)).map(part =>
      part.kind === 'turn' ? part.id : part.kind
    )
  ).toEqual(['T1', 'between', 'T2'])
})

test('every indexed message and answer appears in exactly one part', async () => {
  for (const history of [turns(['one', 'two', 'three']), lateDecision()]) {
    const indexed = TurnIndex.build(history)
      .items.map(({ item }) => item)
      .filter(item => item.kind === 'message' || item.kind === 'answer')
    const parts = await read(history)
    const found = parts.flatMap(part =>
      part.kind === 'turn'
        ? [...part.messages, ...part.answers].map(item => item.id)
        : part.kind === 'between'
          ? part.items
              .filter(item => item.kind === 'message' || item.kind === 'answer')
              .map(item => item.id)
          : []
    )
    expect(found).toHaveLength(indexed.length)
    expect(new Set(found)).toEqual(new Set(indexed.map(item => item.id)))
  }
})

test('a repeated tool id in another turn does not take the late completion', async () => {
  const history = [
    entry('message-one', {
      type: 'message.user',
      messageId: 'one',
      text: 'one',
      steer: false
    }),
    entry('start-one', { type: 'turn.started', turnId: 'one' }),
    entry('tool-one', {
      type: 'tool.started',
      turnId: 'one',
      toolCallId: 'call',
      kind: 'command',
      name: 'first',
      input: 'true'
    }),
    entry('message-two', {
      type: 'message.user',
      messageId: 'two',
      text: 'two',
      steer: true,
      turnId: 'two'
    }),
    entry('start-two', { type: 'turn.started', turnId: 'two' }),
    entry('tool-two', {
      type: 'tool.started',
      turnId: 'two',
      toolCallId: 'call',
      kind: 'command',
      name: 'second',
      input: 'true'
    }),
    entry('tool-end', {
      type: 'tool.completed',
      turnId: 'one',
      toolCallId: 'call',
      status: 'completed',
      output: 'ok',
      exitCode: 0
    })
  ]
  const parts = await read(history)
  expect(
    parts.find(part => part.kind === 'turn' && part.id === 'T1')
  ).toMatchObject({ tools: [{ name: 'first', status: 'completed' }] })
  expect(
    parts.find(part => part.kind === 'turn' && part.id === 'T2')
  ).toMatchObject({ tools: [{ name: 'second', status: 'running' }] })
})

test('a signal stops a local reader before and between parts', async () => {
  const history = turns(['one', 'two'])
  const stopped = new AbortController()
  stopped.abort()
  await expect(read(history, { signal: stopped.signal })).rejects.toMatchObject(
    { kind: 'cancelled' }
  )
  const controller = new AbortController()
  const stream = readTurns(
    hostFor(history),
    { sessionId: 'session-1', signal: controller.signal },
    (_provider, model) => unreadModelName(model)
  )
  expect((await stream.next()).value).toMatchObject({ kind: 'turn', id: 'T1' })
  controller.abort()
  await expect(stream.next()).rejects.toMatchObject({ kind: 'cancelled' })
})

test('finished reads resume after the running maximum; early stops can skip overlapping turns', async () => {
  const history = lateDecision()
  const decision = history.findIndex(item => item.id === 'e41')
  history.splice(decision + 1)
  const first = await read(history)
  expect(
    first.map(part => (part.kind === 'turn' ? part.id : part.kind))
  ).toEqual(['T1', 'T2'])
  expect(first[0]?.throughEntryId).toBe('e41')
  expect(first[1]?.throughEntryId).toBe('e41')
  // T2's message was before T1's late decision and an early cursor skips it.
  expect(await read(history, { after: first[0]?.throughEntryId })).toEqual([])
  history.push(
    entry('new-answer', {
      type: 'text.completed',
      turnId: 'vendor-2',
      text: 'new'
    })
  )
  expect(
    await read(history, { after: first.at(-1)?.throughEntryId })
  ).toMatchObject([
    {
      kind: 'turn',
      id: 'T2',
      continued: true,
      messages: [],
      answers: [{ id: 'new-answer' }],
      throughEntryId: 'new-answer'
    }
  ])
})

test('a discarded late decision cannot advance a finished-read cursor', async () => {
  const history = lateDecision()
  const plan = planRestore(
    { sessionId: 'session-1', at: { turnId: TurnId.nth(2) } },
    history,
    'binding'
  )
  const { throughEventId: _cursor, keptLastItem: _last, ...restoration } = plan
  history.push(
    entry('restore', {
      ...restoration,
      type: 'session.restored',
      restorationId: 'r',
      fromBindingId: 'binding',
      toBindingId: 'next',
      nativePrefix: false
    })
  )
  const parts = await read(history)
  expect(parts).toHaveLength(1)
  expect(parts[0]).toMatchObject({
    kind: 'turn',
    id: 'T1',
    throughEntryId: 'e3'
  })
})

test('a decision with a missing request remains visible', async () => {
  const history = turns(['one'])
  history.splice(
    2,
    0,
    entry('orphan', {
      type: 'question.answered',
      questionId: 'missing',
      turnId: 'vendor-1',
      answers: { '1': { text: 'yes' } },
      text: 'yes'
    })
  )
  expect((await read(history))[0]).toMatchObject({
    requests: [{ request: null, decision: { id: 'orphan', of: null } }]
  })
})

test('the default handoff uses every incoming message and the final answer only', async () => {
  const { formatHandoff } = await import('../format-handoff.js')
  const history = turns(['Find the cache.'])
  history.splice(
    2,
    0,
    entry('steer', {
      type: 'message.user',
      turnId: 'vendor-1',
      text: 'Check the build too.',
      steer: true
    }),
    entry('intermediate', {
      type: 'text.completed',
      turnId: 'vendor-1',
      text: 'Thinking aloud.'
    })
  )
  expect(formatHandoff(await read(history)).text).toBe(
    '[Turns]\nT1 user: Find the cache.\n   user: Check the build too.\n   agent: answer 1\n[End of the earlier conversation. The next message follows.]'
  )
})

test('recent tool details are opt-in and the formatter selects and clips the latest calls', async () => {
  const { formatHandoff } = await import('../format-handoff.js')
  const history = turns(['message'])
  const calls = Array.from({ length: 11 }, (_, i) => [
    entry(`start-tool-${i}`, {
      type: 'tool.started',
      turnId: 'vendor-1',
      toolCallId: `call-${i}`,
      name: `tool-${i}`,
      kind: 'command',
      input: 'a'.repeat(2100)
    }),
    entry(`end-tool-${i}`, {
      type: 'tool.completed',
      turnId: 'vendor-1',
      toolCallId: `call-${i}`,
      status: 'completed',
      output: '',
      structured: { text: 'r'.repeat(600) }
    })
  ])
  history.splice(2, 0, ...calls.flat())
  const ordinary = await read(history)
  expect(ordinary[0]).toMatchObject({
    tools: [
      { name: 'tool-0' },
      ...calls.slice(1).map((_, i) => ({ name: `tool-${i + 1}` }))
    ]
  })
  expect(formatHandoff(ordinary).text).not.toContain('Recent tool calls')
  const parts = (await read(history, { toolDetails: true })).map(part =>
    conversationPartSchema.parse(part)
  )
  const text = formatHandoff(parts).text
  expect(text).not.toContain('\ntool-0\n')
  expect(text.indexOf('\ntool-1\n')).toBeLessThan(text.indexOf('\ntool-10\n'))
  expect(text).toContain(
    `Arguments: ${'a'.repeat(2000)}… [100 characters truncated]`
  )
  expect(text).toContain(
    `Result: {"text":"${'r'.repeat(491)}… [111 characters truncated]`
  )
  expect(
    formatHandoff(parts, {
      limits: { recentToolCalls: 1, toolArgsChars: 13, toolResultChars: 13 }
    }).text
  ).toContain(
    'tool-10\nArguments: aaaaaaaaaaaaa… [2,087 characters truncated]\nResult: {"text":"rrrr… [598 characters truncated]'
  )
  const unlimited = formatHandoff(parts, { limits: false }).text
  expect(unlimited).toContain('\ntool-0\n')
  expect(unlimited).toContain('a'.repeat(2100))
  expect(unlimited).toContain('r'.repeat(600))
  expect(unlimited).not.toContain('characters truncated')
  const exact = formatHandoff(parts, {
    limits: {
      recentToolCalls: 1,
      messageChars: 7,
      answerChars: 8,
      toolArgsChars: 2100,
      toolResultChars: 611
    }
  }).text
  expect(exact).toContain('T1 user: message\n   agent: answer 1')
  expect(exact).toContain(
    `Arguments: ${'a'.repeat(2100)}\nResult: ${JSON.stringify({ text: 'r'.repeat(600) })}\n`
  )
  expect(exact).not.toContain('characters truncated')
})

test('a handoff keeps 60 turns by default, marks the ones it leaves out, and is whole when asked', async () => {
  const { formatHandoff } = await import('../format-handoff.js')
  const parts = await read(
    turns(Array.from({ length: 70 }, (_, i) => `message ${i + 1}`))
  )
  const whole = formatHandoff(parts, { limits: false })
  expect(whole.included).toHaveLength(70)
  expect(whole.leftOut).toEqual([])
  expect(formatHandoff(parts, { limits: { lastTurns: 50 } }).included).toEqual(
    parts.flatMap(part => (part.kind === 'turn' ? [part.id] : []))
  )
  const result = formatHandoff(parts, { summary: 'one two three' })
  expect(result.included.slice(0, 5)).toEqual(['T1', 'T2', 'T3', 'T4', 'T5'])
  expect(result.included.at(-40)).toBe('T31')
  expect(result.text).toContain('one two three')
  expect(result.included).toHaveLength(60)
  expect(result.leftOut.reduce((n, gap) => n + gap.count, 0)).toBe(10)
  for (const gap of result.leftOut)
    expect(result.text).toContain(
      `[${gap.count} turns left out: ${gap.from} to ${gap.to}]`
    )
  expect(
    result.text.endsWith(
      '[End of the earlier conversation. The next message follows.]'
    )
  ).toBe(true)
})

test('the formatter keeps saved and harness summaries whole and cuts characters without splitting emoji', async () => {
  const { formatHandoff } = await import('../format-handoff.js')
  const parts = await read(turns(['A😀BCD']))
  const output = formatHandoff(
    [
      {
        kind: 'summary',
        replaces: [TurnId.nth(1)],
        text: 'saved context',
        throughEntryId: 'old'
      },
      {
        kind: 'harness-summary',
        text: 'harness context',
        throughEntryId: 'old'
      },
      ...parts
    ],
    { limits: { messageChars: 4 } }
  ).text
  expect(output).toContain('[Summary of T1 to T1, made earlier]\nsaved context')
  expect(output).toContain('[Summary by the harness]\nharness context')
  expect(output).toContain('T1 user: A😀BC… [1 characters truncated]')
})

test('huge messages and answers are cut, images are named, and a turn cut off mid-way keeps its message', async () => {
  const { formatHandoff } = await import('../format-handoff.js')
  const huge = '😀'.repeat(2_000_000)
  const history = turns([huge, 'Unanswered']).flatMap((item): LogEntry[] => {
    if (item.type === 'message.user' && item.text === huge)
      return [
        {
          ...item,
          images: [
            { path: '/work/photo.png' },
            { data: 'c2VjcmV0'.repeat(100_000), mediaType: 'image/png' }
          ]
        }
      ]
    if (item.type === 'text.completed')
      return item.id === 'e2' ? [{ ...item, text: huge }] : []
    if (item.type === 'turn.completed') return item.id === 'e3' ? [item] : []
    return [item]
  })
  const parts = await read(history)
  expect(formatHandoff(parts).text).toBe(
    [
      '[Turns]',
      `T1 user: ${'😀'.repeat(1500)}… [1,998,500 characters truncated] [image: /work/photo.png] [1 image]`,
      `   agent: ${'😀'.repeat(3000)}… [1,997,000 characters truncated]`,
      'T2 user: Unanswered',
      '[End of the earlier conversation. The next message follows.]'
    ].join('\n')
  )
  expect(formatHandoff(parts, { limits: false }).text).toContain(huge)
})

test('the formatter passes an agent summary through without cutting it', async () => {
  const { formatHandoff } = await import('../format-handoff.js')
  const summary = 'long-summary '.repeat(350).trim()
  expect(formatHandoff(await read(turns(['one'])), { summary }).text).toContain(
    summary
  )
  expect(
    formatHandoff(await read(turns(['one'])), {
      summary: {
        text: summary,
        from: TurnId.nth(1),
        to: TurnId.nth(1),
        source: 'caller'
      }
    }).text
  ).toContain(summary)
})

test('the formatter carries only the newest harness summary in its place', async () => {
  const { formatHandoff } = await import('../format-handoff.js')
  const parts = await read(turns(['one', 'two']))
  const output = formatHandoff([
    {
      kind: 'harness-summary',
      text: 'old harness summary',
      throughEntryId: 'old'
    },
    parts[0]!,
    {
      kind: 'harness-summary',
      text: 'new harness summary',
      throughEntryId: 'new'
    },
    parts[1]!
  ]).text
  expect(output).not.toContain('old harness summary')
  expect(output.indexOf('one')).toBeLessThan(
    output.indexOf('new harness summary')
  )
  expect(output.indexOf('new harness summary')).toBeLessThan(
    output.indexOf('two')
  )
})

test('a delta whose first turn was summarized falls back to all visible history', async () => {
  const { summarizeRange } = await import('../summarize.js')
  const history = turns(['one', 'two'])
  const plan = planSummary(
    { sessionId: 'session-1', direction: 'up', at: { turnId: TurnId.nth(2) } },
    history,
    'binding'
  )
  history.push(
    entry('delta-summary', {
      type: 'session.compacted',
      compactionId: 'delta-summary',
      direction: 'up',
      pivotTurn: 'T2',
      collapsedTurns: plan.slice.collapsedTurns,
      collapsedTurnIds: plan.slice.collapsedTurnIds,
      collapsedEventIds: plan.collapsedEventIds,
      summary: 'saved',
      composedText: 'saved',
      handoff: 'saved',
      userMessages: plan.userMessages,
      filesChanged: [],
      transcriptPath: null,
      fromBindingId: 'binding',
      toBindingId: 'next',
      nativePrefix: false
    })
  )
  let prompt = ''
  const host = Object.assign(hostFor(history) as object, {
    forksAsItIs: async () => false,
    sessionSnapshot: () => ({
      idle: true,
      agentGone: true,
      expected: { historyRevision: 0 }
    }),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async () => ({}),
    send: async ({ command }: { command: { text: string } }) => {
      prompt = command.text
      throw new Error('fresh marker')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  })
  const result = await summarizeRange(
    host as never,
    { sessionId: 'session-1' },
    {
      sessionDirectory: () => '',
      scratchTarget: async source => source
    },
    TurnId.nth(1)
  )
  expect(result).toMatchObject({ text: null, reason: 'fresh marker' })
  expect(prompt).toContain('saved')
  expect(prompt).toContain('two')
})

test('a custom range prompt replaces the request and fork-only mode never starts a fresh agent', async () => {
  const { summarizeRange } = await import('../summarize.js')
  const history = turns(['one', 'two'])
  const base = hostFor(history) as unknown as {
    readHistory: Parameters<typeof withPages>[0]['readHistory']
  }
  let prompt = ''
  let fresh = 0
  let forks = 0
  let running = false
  const host = {
    ...withPages({
      readHistory: () => ({
        ...base.readHistory(),
        resume: { vendorSessionId: 'vendor' }
      })
    }),
    forksAsItIs: async () => running,
    sessionSnapshot: () => ({
      idle: true,
      agentGone: !running,
      pendingHandoff: null,
      expected: { historyRevision: 0 }
    }),
    ensureAgent: async () => ({}),
    cleanupWork: <T>(action: () => Promise<T>) => action(),
    interactiveRequest: () => undefined,
    createSession: async (input: { start?: { kind: string } }) => {
      if (input.start?.kind === 'fork') {
        forks++
        throw new Error('fork refused')
      }
      fresh++
      return 'scratch'
    },
    send: async ({ command }: { command: { text: string } }) => {
      prompt = command.text
      throw new Error('fresh marker')
    },
    deleteScratch: async () => ({ status: 'deleted' }),
    deleteSession: async () => ({})
  }
  const options: Parameters<typeof summarizeRange>[2] = {
    sessionDirectory: () => '',
    scratchTarget: async source => source
  }
  const custom = await summarizeRange(
    host as never,
    { sessionId: 'session-1', prompt: 'MY REQUEST', words: 17 },
    options
  )
  expect(custom).toMatchObject({ text: null, reason: 'fresh marker' })
  expect(prompt).toMatch(/^MY REQUEST\n\n/)
  expect(prompt).toContain('one')
  expect(prompt).toContain('two')
  running = true
  const refused = await summarizeRange(
    host as never,
    { sessionId: 'session-1', fallback: false },
    options
  )
  expect(refused).toMatchObject({ text: null, reason: 'fork refused' })
  expect(forks).toBe(1)
  expect(fresh).toBe(1)
})

test('handoff names image references without embedding raw image data', async () => {
  const { formatHandoff } = await import('../format-handoff.js')
  const history = turns(['Look'])
  history.splice(
    2,
    0,
    entry('image-steer', {
      type: 'message.user',
      turnId: 'vendor-1',
      text: '',
      steer: true,
      images: [
        { path: '/work/photo.png' },
        { url: 'https://example.test/photo.png' },
        { data: 'c2VjcmV0', mediaType: 'image/png' }
      ]
    })
  )
  const result = formatHandoff(await read(history)).text
  expect(result).toContain(
    '[image: /work/photo.png] [image: https://example.test/photo.png] [1 image]'
  )
  expect(result).not.toContain('c2VjcmV0')
})

test('a turn part names the turnId its saved entries carry, tagged at its start or learned later', async () => {
  // Codex-style: turn.started carries the vendor id.
  expect(
    (await read(turns(['one', 'two']))).map(part =>
      part.kind === 'turn' ? part.vendorTurnId : part.kind
    )
  ).toEqual(['vendor-1', 'vendor-2'])
  // Claude-style: turn.started is untagged; the first tagged entry teaches the id.
  const claude = [
    entry('e0', {
      type: 'message.user',
      messageId: 'm1',
      text: 'hi',
      steer: false
    }),
    entry('e1', { type: 'turn.started' }),
    entry('e2', { type: 'text.completed', turnId: 'msg_01', text: 'hello' }),
    entry('e3', {
      type: 'turn.completed',
      turnId: 'msg_01',
      outcome: 'completed'
    }),
    entry('e4', {
      type: 'message.user',
      messageId: 'm2',
      text: 'again',
      steer: false
    }),
    entry('e5', { type: 'turn.started' }),
    entry('e6', { type: 'text.completed', text: 'untagged' }),
    entry('e7', { type: 'turn.completed', outcome: 'completed' }),
    entry('e8', {
      type: 'message.user',
      messageId: 'm3',
      text: 'last',
      steer: false
    }),
    entry('e9', { type: 'turn.started' }),
    entry('e10', { type: 'text.completed', text: 'answer first' }),
    // Only the turn's end carries the vendor id.
    entry('e11', {
      type: 'turn.completed',
      turnId: 'msg_03',
      outcome: 'completed'
    })
  ]
  const parts = await read(claude)
  expect(
    parts.map(part => (part.kind === 'turn' ? part.vendorTurnId : part.kind))
  ).toEqual(['msg_01', null, 'msg_03'])
  for (const part of parts)
    expect(conversationPartSchema.parse(part)).toEqual(part)
  const first = parts[0]
  expect(first?.kind === 'turn' && first.final?.id).toBe('e2')
  expect(claude.find(item => item.id === 'e2')?.turnId).toBe('msg_01')
})

test("a message the harness took from elsewhere is its vendor turn's message, never a later turn's", async () => {
  const history = [
    ...turns(['one']),
    entry('e20', {
      type: 'turn.started',
      turnId: 'vendor-2',
      startedBy: { kind: 'vendor' }
    }),
    entry('e21', {
      type: 'message.user',
      turnId: 'vendor-2',
      text: 'queued by another client',
      steer: false,
      sentBy: { kind: 'vendor', clientId: 'c1' }
    }),
    entry('e22', { type: 'text.completed', turnId: 'vendor-2', text: 'two' }),
    entry('e23', {
      type: 'turn.completed',
      turnId: 'vendor-2',
      outcome: 'completed'
    }),
    // A later turn the harness starts with no message, such as a goal's.
    entry('e30', {
      type: 'turn.started',
      turnId: 'vendor-3',
      startedBy: { kind: 'vendor' }
    }),
    entry('e31', {
      type: 'turn.completed',
      turnId: 'vendor-3',
      outcome: 'completed'
    })
  ]
  const index = TurnIndex.build(history)
  expect(index.turns.map(turn => [turn.id, turn.you])).toEqual([
    ['T1', 'e0'],
    ['T2', 'e21'],
    ['T3', null]
  ])
  const parts = (await read(history)).flatMap(part =>
    part.kind === 'turn' ? [part] : []
  )
  expect(parts.map(part => [part.id, part.first?.text ?? null])).toEqual([
    ['T1', 'one'],
    ['T2', 'queued by another client'],
    ['T3', null]
  ])
  const { turns: read2 } = await readConversation(hostFor(history), {
    sessionId: 'session-1'
  })
  expect(read2.map(turn => [turn.id, turn.you?.text ?? null])).toEqual([
    ['T1', 'one'],
    ['T2', 'queued by another client'],
    ['T3', null]
  ])
})
