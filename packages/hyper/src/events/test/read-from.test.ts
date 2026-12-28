import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { DurableSessionStore } from '../../host/session-store.js'
import { sourceKey } from '../../keeper/record.js'
import { incarnation, sessionId, stdio } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import type { JsonValue } from '../json.js'
import {
  createSharedProjection,
  makeEntry,
  sharedEntries
} from '../projection.js'
import type { SharedEntry } from '../schema.js'

type History = Parameters<typeof sharedEntries>[1]
const definition = fixtureDefinition(
  sessionId,
  incarnation,
  {},
  { hash: '', tools: [] }
)
const nextIncarnation = 'next' as typeof incarnation
const nextDefinition = fixtureDefinition(
  sessionId,
  nextIncarnation,
  {},
  { hash: '', tools: [] }
)
const event = (id: string, fields: object) =>
  JSON.parse(JSON.stringify(makeEntry(sessionId, fields, id, 1))) as JsonValue
const row = (n: number, change: unknown) => ({
  type: 'change' as const,
  cursor: { entry: n, eventIndex: null },
  incarnation,
  definition,
  resume: undefined,
  change: change as JsonValue
})
const key = (offset: number, kind: string) =>
  sourceKey({
    anchor: {
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: 20,
      byteOffset: offset
    },
    kind
  })

const readAfter = (history: History, after: string | null, raw: boolean) => {
  const full = sharedEntries(sessionId, history, true)
  const start =
    after === null ? 0 : full.findLastIndex(entry => entry.id === after) + 1
  return full
    .slice(start)
    .filter(entry => raw || entry.type !== 'raw' || entry.issue !== undefined)
}

const history = {
  definition,
  resume: undefined,
  historyRevision: 18,
  entries: [
    row(
      1,
      event('queued', {
        type: 'message.queued',
        messageId: 'queued',
        text: 'later',
        from: { kind: 'agent', id: 'peer' }
      })
    ),
    row(2, event('start', { type: 'turn.started', turnId: 'turn' })),
    row(
      3,
      event('approval', {
        type: 'approval.requested',
        turnId: 'turn',
        approvalId: 'approval',
        subject: { kind: 'other', title: 'tool' },
        choices: []
      })
    ),
    row(
      4,
      event('compact', {
        type: 'compaction.started',
        turnId: 'turn',
        attemptId: 'compact'
      })
    ),
    row(5, { kind: 'quit-turn', turnId: 'turn' }),
    row(
      6,
      event('end', {
        type: 'turn.completed',
        turnId: 'turn',
        outcome: 'stopped'
      })
    ),
    row(
      7,
      event('approval-end', {
        type: 'approval.resolved',
        turnId: 'turn',
        approvalId: 'approval',
        outcome: 'withdrawn'
      })
    ),
    row(
      8,
      event('late-compact', {
        type: 'compaction.finished',
        turnId: 'turn',
        attemptId: 'compact',
        outcome: 'completed',
        message: null
      })
    ),
    row(9, { type: 'notice', message: false, at: 1 }),
    {
      type: 'batch' as const,
      cursor: { entry: 10, eventIndex: null },
      incarnation,
      definition,
      resume: undefined,
      batch: {
        savedSeq: 20,
        activeTurnId: null,
        ends: [],
        resume: undefined,
        display: [
          {
            type: 'event' as const,
            key: key(1, 'notice'),
            event: { type: 'notice', message: 'one', at: 1 }
          },
          {
            type: 'event' as const,
            key: key(3, 'notice'),
            event: { type: 'notice', message: 'two', at: 1 }
          }
        ],
        raw: [
          {
            type: 'raw' as const,
            key: key(2, 'raw'),
            frame: { data: 'raw' },
            at: 1
          }
        ]
      }
    },
    row(
      11,
      event('queued-done', {
        type: 'message.resolved',
        messageId: 'queued',
        outcome: 'delivered'
      })
    ),
    row(12, event('last', { type: 'notice', message: 'last' })),
    row(13, {
      operationId: 'switch-op',
      fingerprint: 'fixture',
      event: event('switch', {
        type: 'session.switched',
        from: {
          bindingId: 'old',
          provider: 'fake',
          model: 'old',
          seenThrough: null
        },
        to: {
          bindingId: 'next',
          provider: 'fake',
          model: 'new',
          settings: {},
          resumed: false
        },
        mode: 'full',
        turns: { first: null, last: null },
        attachments: [],
        forkSummary: 'unsupported',
        handoff: 'context'
      })
    }),
    {
      type: 'batch' as const,
      cursor: { entry: 14, eventIndex: null },
      incarnation: nextIncarnation,
      definition: nextDefinition,
      resume: undefined,
      batch: {
        savedSeq: 21,
        activeTurnId: 'handoff-turn',
        ends: [],
        resume: undefined,
        starts: [
          { turnId: 'handoff-turn', commandId: 'replacement/switch-op' }
        ],
        display: [
          {
            type: 'event' as const,
            key: sourceKey({
              anchor: {
                incarnation: nextIncarnation,
                connection: stdio,
                dir: 'in',
                seq: 21,
                byteOffset: 5
              },
              kind: 'handoff-start'
            }),
            event: { type: 'turn.started', turnId: 'handoff-turn', at: 1 }
          }
        ],
        raw: []
      }
    },
    row(
      15,
      event('tool-start', {
        type: 'tool.started',
        turnId: 'handoff-turn',
        toolCallId: 'tool',
        kind: 'command',
        name: 'shell',
        input: 'hi'
      })
    ),
    row(
      16,
      event('tool-output', {
        type: 'tool.output',
        turnId: 'handoff-turn',
        toolCallId: 'tool',
        text: 'progress'
      })
    ),
    row(
      17,
      event('helper', {
        type: 'helper.started',
        turnId: 'handoff-turn',
        helperId: 'helper'
      })
    ),
    row(
      18,
      event('question', {
        type: 'question',
        turnId: 'handoff-turn',
        questionId: 'question',
        questions: [
          {
            id: '1',
            text: 'Continue?',
            options: [],
            multiSelect: false,
            allowsText: true
          }
        ],
        request: null
      })
    )
  ]
} as History

const histories = [
  history,
  { ...history, entries: history.entries.slice(0, 3), historyRevision: 3 },
  { ...history, entries: history.entries.slice(0, 8), historyRevision: 8 },
  { ...history, entries: history.entries.slice(0, 12), historyRevision: 12 },
  { ...history, entries: history.entries.slice(0, 16), historyRevision: 16 }
]

test.each(
  histories
)('every raw and display position returns the same public suffix', history => {
  const all = sharedEntries(sessionId, history, true)
  expect(
    all.filter(entry => entry.type !== 'raw' || entry.issue !== undefined)
  ).toEqual(sharedEntries(sessionId, history, false))
  if (history.historyRevision === 18) {
    expect(
      all.some(entry => entry.type === 'raw' && entry.issue !== undefined)
    ).toBe(true)
    expect(
      all.some(entry => entry.type === 'raw' && entry.issue === undefined)
    ).toBe(true)
    expect(
      all
        .filter(entry => entry.type === 'compaction.finished')
        .map(entry => entry.outcome)
    ).toEqual(['interrupted', 'completed'])
    expect(all.some(entry => entry.type === 'approval.resolved')).toBe(true)
    expect(all.some(entry => entry.type === 'session.handoff')).toBe(true)
    expect(all.some(entry => entry.type === 'tool.started')).toBe(true)
    expect(all.some(entry => entry.type === 'question')).toBe(true)
  }
  for (let position = 0; position <= history.entries.length; position++) {
    const project = createSharedProjection(sessionId)
    const before = project(
      { ...history, entries: history.entries.slice(0, position) },
      true
    )
    const restored = createSharedProjection(
      sessionId,
      undefined,
      undefined,
      undefined,
      project.checkpoint()
    )
    const after = restored(
      { ...history, entries: history.entries.slice(position) },
      true
    )
    expect([...before, ...after]).toEqual(all)
  }
  for (const after of [null, ...all.map(entry => entry.id)]) {
    const start =
      after === null ? 0 : all.findIndex(entry => entry.id === after) + 1
    for (const raw of [false, true]) {
      const expected = all
        .slice(start)
        .filter(
          (entry: SharedEntry) =>
            raw || entry.type !== 'raw' || entry.issue !== undefined
        )
      expect(readAfter(history, after, raw), `${after}/${raw}`).toEqual(
        expected
      )
    }
  }
})

test('duplicate saved IDs make an ID alone unable to name the last position', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hyper-read-duplicate-'))
  const store = DurableSessionStore.create(dir, definition)
  try {
    store.appendHistory('first-operation', [
      event('same-id', { type: 'notice', message: 'first' })
    ])
    store.appendHistory('second-operation', [
      event('same-id', { type: 'notice', message: 'second' })
    ])
    const duplicated: History = {
      definition,
      resume: undefined,
      historyRevision: store.historyRevision(),
      entries: [...store.history(true)]
    }
    const full = sharedEntries(sessionId, duplicated, true)
    expect(full.map(entry => entry.id)).toEqual(['same-id', 'same-id'])
    // Damaged histories resume after the last occurrence.
    expect(readAfter(duplicated, full.at(-1)!.id, true)).toEqual([])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a prior open compaction can create an event without any reference in the suffix', () => {
  const withPrior = {
    ...history,
    historyRevision: 3,
    entries: [
      row(
        1,
        event('prior-compaction', {
          type: 'compaction.started',
          turnId: null,
          attemptId: 'old'
        })
      ),
      row(2, event('later-turn', { type: 'turn.started', turnId: 'later' })),
      row(
        3,
        event('later-end', {
          type: 'turn.completed',
          turnId: 'later',
          outcome: 'completed'
        })
      )
    ]
  } as History
  const withoutPrior = { ...withPrior, entries: withPrior.entries.slice(1) }
  const full = sharedEntries(sessionId, withPrior, true)
  for (let position = 0; position <= withPrior.entries.length; position++) {
    const project = createSharedProjection(sessionId)
    const before = project(
      { ...withPrior, entries: withPrior.entries.slice(0, position) },
      true
    )
    const restored = createSharedProjection(
      sessionId,
      undefined,
      undefined,
      undefined,
      project.checkpoint()
    )
    const after = restored(
      { ...withPrior, entries: withPrior.entries.slice(position) },
      true
    )
    expect([...before, ...after]).toEqual(full)
  }
  const suffix = sharedEntries(sessionId, withoutPrior, true)
  expect(full.some(entry => entry.type === 'compaction.finished')).toBe(true)
  expect(suffix.some(entry => entry.type === 'compaction.finished')).toBe(false)
  expect(
    full.find(entry => entry.type === 'compaction.finished')
  ).toMatchObject({ outcome: 'interrupted', attemptId: 'old' })
})

test.each([
  [
    'unknown queued message',
    [
      {
        type: 'message.queued',
        messageId: 'q',
        text: 'queued',
        from: { kind: 'agent', id: 'peer' }
      },
      {
        type: 'message.resolved',
        messageId: 'q',
        outcome: 'unknown',
        reason: 'No receipt.'
      },
      { type: 'notice', message: 'later' }
    ]
  ],
  [
    'limits between turns',
    [
      { type: 'turn.started', turnId: 't' },
      { type: 'limits', plan: null, windows: [] },
      { type: 'turn.completed', turnId: 't', outcome: 'completed' }
    ]
  ],
  [
    'late notice for a completed turn',
    [
      { type: 'turn.started', turnId: 't' },
      { type: 'turn.completed', turnId: 't', outcome: 'completed' },
      { type: 'notice', turnId: 't', message: 'late' }
    ]
  ],
  [
    'old open tool',
    [
      {
        type: 'tool.started',
        toolCallId: 'tool',
        kind: 'command',
        name: 'shell',
        input: 'echo'
      },
      { type: 'turn.started', turnId: 'next' },
      { type: 'tool.output', toolCallId: 'tool', text: 'partial' },
      {
        type: 'tool.completed',
        toolCallId: 'tool',
        status: 'completed',
        output: 'partial'
      },
      { type: 'turn.completed', turnId: 'next', outcome: 'completed' }
    ]
  ],
  [
    'one unfinished turn',
    [
      { type: 'turn.started', turnId: 'long' },
      ...Array.from({ length: 24 }, (_, index) => ({
        type: 'text.delta',
        turnId: 'long',
        itemId: 'text',
        text: `part-${index}`
      }))
    ]
  ]
] as const)('checkpoint replay handles %s at every row', (_name, events) => {
  const rows = events.map((fields, index) =>
    row(index + 1, event(`item-${index}`, fields))
  )
  const value: History = {
    definition,
    resume: undefined,
    historyRevision: rows.length,
    entries: rows
  }
  const expected = sharedEntries(sessionId, value, true)
  for (let position = 0; position <= rows.length; position++) {
    const project = createSharedProjection(sessionId)
    const before = project({ ...value, entries: rows.slice(0, position) }, true)
    const restored = createSharedProjection(
      sessionId,
      undefined,
      undefined,
      undefined,
      project.checkpoint()
    )
    const after = restored({ ...value, entries: rows.slice(position) }, true)
    expect([...before, ...after]).toEqual(expected)
    expect(
      [...before, ...after].filter(
        entry => entry.type !== 'raw' || entry.issue !== undefined
      )
    ).toEqual(sharedEntries(sessionId, value, false))
  }
})
