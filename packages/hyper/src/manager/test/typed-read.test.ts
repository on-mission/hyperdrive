import { cpSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { expect, onTestFinished, test, vi } from 'vitest'
import { conversationChange, stopOpenTool } from '../../conversation/history.js'
import { createId } from '../../events/id.js'
import { eventId, makeEntry } from '../../events/projection.js'
import { recentPart } from '../../events/recent.js'
import type { PublicEntry } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'
import * as keeperHost from '../../host/host.js'
import { DurableSessionStore } from '../../host/session-store.js'
import type { Seq, SourceKey } from '../../keeper/record.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import { testTempRoot } from '../../test/temp-root.js'

const fixture = fileURLToPath(
  new URL('../../host/test/fixtures/store-v3', import.meta.url)
)
const sessionId = 'fixture-session'

/**
 * Folds the standard consumers ask for. The Activity panel wants session
 * state, turns, usage, approvals and questions. Compaction, messages, tools
 * and notices are the other reads that name a type list. Random subsets are
 * added beside these.
 */
const consumers: readonly (readonly PublicEntry['type'][])[] = [
  ['session.state', 'turn.started', 'turn.completed', 'usage'],
  ['approval.requested', 'approval.resolved'],
  ['question', 'question.answered'],
  ['compaction.started', 'compaction.finished'],
  ['message.user', 'text.completed'],
  ['tool.started', 'tool.output', 'tool.completed'],
  ['notice'],
  ['session.forked', 'session.switched', 'session.restored'],
  ['raw']
]

const tokens = {
  input: 1,
  cachedRead: 0,
  cacheCreation: 0,
  output: 1,
  reasoning: 0,
  total: 2
}

const script = (bindingId: string): JsonValue[] => {
  const attemptId = createId()
  const messageId = createId()
  const entries = [
    makeEntry(sessionId, {
      type: 'message.user',
      messageId,
      text: 'typed read',
      steer: false
    }),
    makeEntry(sessionId, { type: 'turn.started', turnId: 'hold' }),
    makeEntry(sessionId, {
      type: 'approval.requested',
      turnId: 'hold',
      approvalId: 'ap-typed',
      subject: { kind: 'command', command: 'pwd' },
      choices: [
        { id: 'allow', origin: 'request', effect: 'approve', scope: 'once' },
        { id: 'cancel', origin: 'hyper', effect: 'cancel', scope: 'once' }
      ]
    }),
    makeEntry(sessionId, {
      type: 'text.completed',
      turnId: 'hold',
      text: 'held behind the approval'
    }),
    makeEntry(sessionId, { type: 'turn.started', turnId: 'quit-1' }),
    { kind: 'quit-turn', turnId: 'quit-1' },
    makeEntry(sessionId, {
      type: 'turn.completed',
      turnId: 'quit-1',
      outcome: 'stopped'
    }),
    makeEntry(sessionId, {
      type: 'compaction.started',
      turnId: 'compact-1',
      attemptId
    }),
    makeEntry(sessionId, {
      type: 'turn.completed',
      turnId: 'compact-1',
      outcome: 'completed'
    }),
    makeEntry(sessionId, { type: 'notice', message: 'typed notice' }),
    makeEntry(sessionId, {
      type: 'usage',
      turnId: 'compact-1',
      model: 'gpt-5.4',
      tokens,
      cost: null,
      context: { used: null, limit: null }
    }),
    makeEntry(sessionId, {
      type: 'tool.started',
      turnId: 'compact-1',
      toolCallId: 'tool-typed',
      name: 'Bash',
      kind: 'command',
      input: 'pwd'
    }),
    makeEntry(sessionId, {
      type: 'tool.completed',
      turnId: 'compact-1',
      toolCallId: 'tool-typed',
      output: 'ok',
      status: 'stopped'
    }),
    makeEntry(sessionId, {
      type: 'question',
      questionId: 'q-typed',
      questions: [
        {
          id: '1',
          text: 'Which?',
          options: [],
          multiSelect: false,
          allowsText: true
        }
      ],
      request: null
    }),
    makeEntry(sessionId, {
      type: 'question.answered',
      questionId: 'q-typed',
      answers: { '1': { text: 'A' } },
      text: 'A'
    }),
    makeEntry(sessionId, {
      type: 'session.forked',
      from: {
        sessionId,
        bindingId,
        throughTurn: null,
        ephemeral: false
      }
    })
  ]
  return JSON.parse(JSON.stringify(entries)) as JsonValue[]
}

const openManager = (dataDirectory: string) =>
  createTestSessionManager({
    dataDirectory,
    socketRoot: dirname(dataDirectory),
    keeperBinary: 'unused',
    providers: []
  })

const collect = async (
  manager: Awaited<ReturnType<typeof openManager>>,
  input: {
    raw?: boolean
    after?: string | null
    messages?: number
    types?: readonly PublicEntry['type'][]
  }
) => {
  const entries: PublicEntry[] = []
  const result = await manager.read({ sessionId, ...input }, entry => {
    entries.push(entry)
  })
  return { entries, ...result }
}

const filtered = (
  entries: readonly PublicEntry[],
  types: readonly PublicEntry['type'][],
  sequenced = false
) =>
  entries
    .filter(entry => types.includes(entry.type))
    .map(entry => {
      if (sequenced) return entry
      const { seq: _, ...unsequenced } = entry
      return unsequenced
    })

const sessionDatabases = (dataDirectory: string) => {
  const root = join(dataDirectory, 'sessions', sessionId)
  return [
    join(root, 'session.sqlite'),
    ...readdirSync(join(root, 'incarnations')).map(name =>
      join(root, 'incarnations', name, 'session.sqlite')
    )
  ]
}

const execSql = (dataDirectory: string, sql: string) => {
  for (const file of sessionDatabases(dataDirectory)) {
    const db = new DatabaseSync(file)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }
}

const dropTypeIndex = (dataDirectory: string) => {
  execSql(
    dataDirectory,
    'DROP TABLE IF EXISTS history_type; DROP TABLE IF EXISTS history_type_mark'
  )
}

test('a typed read equals the full read filtered, including backfill, fallback, and subscribe', async () => {
  const base = await mkdtemp(join(testTempRoot(), 'hyper-typed-read-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  cpSync(fixture, dataDirectory, { recursive: true })
  const sessionDir = join(dataDirectory, 'sessions', sessionId)
  const incarnation = readdirSync(join(sessionDir, 'incarnations'))[0]
  if (incarnation === undefined) throw new Error('fixture has no incarnation')
  const migrated = await openManager(dataDirectory)
  await migrated.close()
  const store = DurableSessionStore.open<JsonValue>(
    join(sessionDir, 'incarnations', incarnation)
  )
  try {
    const { activeTurnId, savedSeq, resume } = store.state()
    await store.commit({
      savedSeq: ((savedSeq ?? 0) + 1) as Seq,
      activeTurnId,
      resume,
      display: [],
      raw: [
        {
          type: 'raw',
          key: 'raw-only' as SourceKey,
          frame: { vendor: true },
          at: Date.now()
        }
      ],
      starts: [],
      ends: []
    })
    store.appendHistory('typed-read', script(incarnation))
  } finally {
    store.close()
  }

  const manager = await openManager(dataDirectory)
  try {
    const full = await collect(manager, {})
    const fullRaw = await collect(manager, { raw: true })
    expect(full.historyVersion).toBe(fullRaw.historyVersion)
    const rawTypes = ['raw'] as const
    const rawOnly = await collect(manager, { raw: true, types: rawTypes })
    expect(rawOnly.entries).toEqual(filtered(fullRaw.entries, rawTypes))
    expect(
      rawOnly.entries.some(
        entry => entry.type === 'raw' && entry.issue === undefined
      )
    ).toBe(true)
    const unfilled = DurableSessionStore.open<JsonValue>(
      join(sessionDir, 'incarnations', incarnation)
    )
    try {
      expect(unfilled.typedThrough()).toBe(0)
    } finally {
      unfilled.close()
    }
    const present = [...new Set(full.entries.map(entry => entry.type))]
    let state = 11
    const random = () => {
      state = (state * 1103515245 + 12345) % 2147483648
      return state
    }
    const randomSubsets: PublicEntry['type'][][] = []
    for (let index = 0; index < 8; index++) {
      const size = (random() % present.length) + 1
      const chosen = new Set<PublicEntry['type']>()
      while (chosen.size < size) {
        const type = present[random() % present.length]
        if (type !== undefined) chosen.add(type)
      }
      randomSubsets.push([...chosen])
    }
    const subsets = [
      ...consumers,
      ...present.map(type => [type]),
      ...randomSubsets,
      [] as PublicEntry['type'][]
    ]
    for (const types of subsets) {
      const typed = await collect(manager, { types })
      expect(typed.entries, types.join(',')).toEqual(
        filtered(full.entries, types)
      )
      expect(typed.historyVersion).toBe(full.historyVersion)
      expect(typed.older).toBe(false)
      expect(typed.newer).toBe(false)
      const raw = await collect(manager, { types, raw: true })
      expect(raw.entries, `raw ${types.join(',')}`).toEqual(
        filtered(fullRaw.entries, types)
      )
    }

    const anchor = full.entries.find(entry => entry.type !== 'notice')
    if (anchor === undefined) throw new Error('The fixture has no anchor.')
    const after = await collect(manager, {
      after: anchor.id,
      types: ['notice']
    })
    const fullAfter = await collect(manager, { after: anchor.id })
    expect(after.entries).toEqual(filtered(fullAfter.entries, ['notice']))
    expect(after.older).toBe(true)
    expect(after.historyVersion).toBe(full.historyVersion)

    const messageTypes = ['message.user', 'text.completed', 'notice'] as const
    const typedWindow = await collect(manager, {
      types: messageTypes,
      messages: 1
    })
    const expectedWindow = recentPart(
      filtered(full.entries, messageTypes),
      1,
      {}
    )
    if (expectedWindow === undefined) throw new Error('No message window.')
    expect(typedWindow.entries).toEqual(expectedWindow.entries)
    expect(typedWindow.older).toBe(expectedWindow.older)
    expect(typedWindow.newer).toBe(expectedWindow.newer)

    const notices = filtered(full.entries, ['notice'], true)
    const got: PublicEntry[] = []
    const stop = await manager.subscribe(
      { sessionId, after: null, types: ['notice'] },
      entry => {
        got.push(entry)
      }
    )
    try {
      await expect.poll(() => got).toEqual(notices)
    } finally {
      stop()
    }

    const indexed = DurableSessionStore.open<JsonValue>(
      join(sessionDir, 'incarnations', incarnation)
    )
    try {
      expect(indexed.typedThrough()).toBe(0)
      await indexed.ensureHistoryTypes()
      expect(indexed.typedThrough()).toBe(indexed.historyRevision())
      expect(
        indexed.historyTypePositions(['notice'], 0, indexed.typedThrough())
      ).not.toHaveLength(0)
      const types = ['notice', 'session.state'] as const
      expect((await collect(manager, { types })).entries).toEqual(
        filtered(full.entries, types)
      )
    } finally {
      indexed.close()
    }
  } finally {
    await manager.close()
  }

  dropTypeIndex(dataDirectory)
  const fallback = await openManager(dataDirectory)
  try {
    const full = await collect(fallback, {})
    const typed = await collect(fallback, {
      types: ['notice', 'turn.completed', 'session.forked']
    })
    expect(typed.entries).toEqual(
      filtered(full.entries, ['notice', 'turn.completed', 'session.forked'])
    )
    expect(typed.historyVersion).toBe(full.historyVersion)
    const bare = DurableSessionStore.open<JsonValue>(
      join(sessionDir, 'incarnations', incarnation)
    )
    try {
      expect(bare.hasHistoryType()).toBe(false)
    } finally {
      bare.close()
    }
  } finally {
    await fallback.close()
  }
})

test('a typed read keeps a wrapped notice and a diagnostic raw entry', async () => {
  const base = await mkdtemp(
    join(testTempRoot(), 'hyper-typed-read-projected-')
  )
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  cpSync(fixture, dataDirectory, { recursive: true })
  const sessionDir = join(dataDirectory, 'sessions', sessionId)
  const incarnation = readdirSync(join(sessionDir, 'incarnations'))[0]
  if (incarnation === undefined) throw new Error('fixture has no incarnation')
  const migrated = await openManager(dataDirectory)
  await migrated.close()
  const store = DurableSessionStore.open<JsonValue>(
    join(sessionDir, 'incarnations', incarnation)
  )
  try {
    store.appendHistory('projected-types', [
      conversationChange(
        'op-wrap',
        'fp-wrap',
        makeEntry(sessionId, {
          type: 'text.completed',
          text: 'wrapped body',
          turnId: 'wrap'
        }),
        'from the wrapper'
      ),
      { type: 'text.completed', text: 1 }
    ])
  } finally {
    store.close()
  }

  const manager = await openManager(dataDirectory)
  try {
    const full = await collect(manager, {})
    expect(
      full.entries.some(
        entry => entry.type === 'notice' && entry.message === 'from the wrapper'
      )
    ).toBe(true)
    expect(
      full.entries.some(
        entry => entry.type === 'raw' && entry.issue !== undefined
      )
    ).toBe(true)
    for (const types of [['notice'], ['text.completed'], ['raw']] as const) {
      const typed = await collect(manager, { types: [...types] })
      expect(typed.entries, types.join(',')).toEqual(
        filtered(full.entries, [...types])
      )
    }
  } finally {
    await manager.close()
  }
})

test.each([
  'write',
  'backfill'
])('a state-only read preserves raw approval facts with %s', async indexing => {
  const base = await mkdtemp(
    join(testTempRoot(), 'hyper-typed-read-raw-approval-')
  )
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  cpSync(fixture, dataDirectory, { recursive: true })
  const sessionDir = join(dataDirectory, 'sessions', sessionId)
  const incarnation = readdirSync(join(sessionDir, 'incarnations'))[0]
  if (incarnation === undefined) throw new Error('fixture has no incarnation')
  const migrated = await openManager(dataDirectory)
  await migrated.close()

  const requestId = 'raw-approval-request'
  const resolution = makeEntry(sessionId, {
    type: 'raw',
    issue: 'unreadable approval resolution body',
    frame: { type: 'approval.resolved', approvalId: requestId }
  })
  const directory = join(sessionDir, 'incarnations', incarnation)
  const store = DurableSessionStore.open<JsonValue>(directory)
  try {
    await store.ensureHistoryTypes()
    store.appendHistory('raw-approval', [
      {
        type: 'raw',
        formatVersion: 1,
        sessionId,
        id: requestId,
        at: resolution.at - 1,
        issue: 'unreadable approval request body',
        frame: { type: 'approval.requested', approvalId: requestId }
      },
      conversationChange('raw-resolution', 'fingerprint', resolution)
    ])
    expect(store.typedThrough()).toBe(store.historyRevision())
  } finally {
    store.close()
  }
  if (indexing === 'backfill')
    execSql(
      dataDirectory,
      'DELETE FROM history_type; UPDATE history_type_mark SET position = 0'
    )

  const manager = await openManager(dataDirectory)
  try {
    const types = ['session.state'] as const
    const full = filtered((await collect(manager, {})).entries, types)
    expect(full).toContainEqual(
      expect.objectContaining({
        id: eventId(`state/${requestId}`),
        state: 'waiting'
      })
    )
    expect(full).toContainEqual(
      expect.objectContaining({
        id: eventId(`state/${resolution.id}`),
        state: 'idle'
      })
    )
    expect((await collect(manager, { types })).entries).toEqual(full)
    if (indexing === 'backfill') {
      const unfilled = DurableSessionStore.open<JsonValue>(directory)
      try {
        expect(unfilled.typedThrough()).toBe(0)
        await unfilled.ensureHistoryTypes()
      } finally {
        unfilled.close()
      }
      expect((await collect(manager, { types })).entries).toEqual(full)
    }
  } finally {
    await manager.close()
  }

  const indexed = DurableSessionStore.open<JsonValue>(directory)
  try {
    expect(indexed.typedThrough()).toBe(indexed.historyRevision())
  } finally {
    indexed.close()
  }
})

test('a tool completion read suppresses a late vendor completion after a stop', async () => {
  const base = await mkdtemp(
    join(testTempRoot(), 'hyper-typed-read-tool-stop-')
  )
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  cpSync(fixture, dataDirectory, { recursive: true })
  const sessionDir = join(dataDirectory, 'sessions', sessionId)
  const incarnation = readdirSync(join(sessionDir, 'incarnations'))[0]
  if (incarnation === undefined) throw new Error('fixture has no incarnation')
  const migrated = await openManager(dataDirectory)
  await migrated.close()

  const toolCallId = 'tool-late-completion'
  const start = makeEntry(sessionId, {
    type: 'tool.started',
    toolCallId,
    name: 'Bash',
    kind: 'command',
    input: 'pwd'
  })
  if (start.type !== 'tool.started') throw new Error('Expected a tool start.')
  const stopped = stopOpenTool(
    { start, output: ['partial output'] },
    start.at + 1
  )
  const store = DurableSessionStore.open<JsonValue>(
    join(sessionDir, 'incarnations', incarnation)
  )
  try {
    store.appendHistory(
      'late-tool-completion',
      JSON.parse(JSON.stringify([start, stopped])) as JsonValue[]
    )
    const { savedSeq, resume } = store.state()
    await store.commit({
      savedSeq: ((savedSeq ?? 0) + 1) as Seq,
      activeTurnId: null,
      resume,
      display: [
        {
          type: 'event',
          key: 'tool-late-completion' as SourceKey,
          event: {
            type: 'tool.completed',
            toolCallId,
            status: 'completed',
            at: start.at + 2,
            output: 'late vendor output'
          }
        }
      ],
      raw: [],
      starts: [],
      ends: []
    })
  } finally {
    store.close()
  }

  const manager = await openManager(dataDirectory)
  try {
    const types = ['tool.completed'] as const
    const full = filtered((await collect(manager, {})).entries, types)
    expect(
      full.filter(
        entry =>
          entry.type === 'tool.completed' && entry.toolCallId === toolCallId
      )
    ).toMatchObject([stopped])
    expect((await collect(manager, { types })).entries).toEqual(full)
  } finally {
    await manager.close()
  }
})

test('a typed live subscription replays the whole log and filters its listener', async () => {
  const base = await mkdtemp(join(testTempRoot(), 'hyper-typed-read-live-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  cpSync(fixture, dataDirectory, { recursive: true })
  const sessionDir = join(dataDirectory, 'sessions', sessionId)
  const incarnation = readdirSync(join(sessionDir, 'incarnations'))[0]
  if (incarnation === undefined) throw new Error('fixture has no incarnation')
  const migrated = await openManager(dataDirectory)
  await migrated.close()
  const store = DurableSessionStore.open<JsonValue>(
    join(sessionDir, 'incarnations', incarnation)
  )
  try {
    store.appendHistory('typed-live', [
      JSON.parse(
        JSON.stringify(
          makeEntry(sessionId, { type: 'notice', message: 'live notice' })
        )
      )
    ])
  } finally {
    store.close()
  }

  const openHost = keeperHost.createKeeperHost
  let typedWalks = 0
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = openHost(options)
      return {
        ...host,
        historyPagesTyped(view, types) {
          typedWalks += 1
          return host.historyPagesTyped(view, types)
        }
      }
    })
  const manager = await openManager(dataDirectory)
  try {
    const full = await collect(manager, {})
    const notices = filtered(full.entries, ['notice'], true)
    expect(
      notices.some(
        entry => entry.type === 'notice' && entry.message === 'live notice'
      )
    ).toBe(true)
    typedWalks = 0
    const got: PublicEntry[] = []
    const stop = await manager.subscribe(
      { sessionId, after: null, types: ['notice'] },
      entry => {
        got.push(entry)
      }
    )
    try {
      await expect.poll(() => got).toEqual(notices)
      expect(typedWalks).toBe(0)
      typedWalks = 0
      const typed = await collect(manager, { types: ['notice'] })
      expect(typed.entries).toEqual(filtered(notices, ['notice']))
      expect(typedWalks).toBeGreaterThan(0)
    } finally {
      stop()
    }
  } finally {
    spy.mockRestore()
    await manager.close()
  }
})

test('a typed read falls back when the marker is missing or the backfill throws', async () => {
  const prepare = async (name: string) => {
    const base = await mkdtemp(
      join(testTempRoot(), `hyper-typed-read-${name}-`)
    )
    onTestFinished(() => rm(base, { recursive: true, force: true }))
    const dataDirectory = join(base, 'data')
    cpSync(fixture, dataDirectory, { recursive: true })
    const migrated = await openManager(dataDirectory)
    await migrated.close()
    return dataDirectory
  }
  const readTurnEnds = async (dataDirectory: string) => {
    const manager = await openManager(dataDirectory)
    try {
      const full = await collect(manager, {})
      const typed = await collect(manager, { types: ['turn.completed'] })
      expect(full.entries.some(entry => entry.type === 'turn.completed')).toBe(
        true
      )
      expect(typed.entries).toEqual(filtered(full.entries, ['turn.completed']))
    } finally {
      await manager.close()
    }
  }

  const missingMarker = await prepare('marker')
  execSql(missingMarker, 'DROP TABLE IF EXISTS history_type_mark')
  await readTurnEnds(missingMarker)

  const broken = await prepare('backfill')
  execSql(
    broken,
    `DELETE FROM history_type_mark;
     DROP TABLE history_type;
     CREATE TABLE history_type (nope INTEGER)`
  )
  await readTurnEnds(broken)
})
