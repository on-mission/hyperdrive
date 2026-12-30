import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { sharedEntries } from '../../events/projection.js'
import type { JsonValue } from '../../events/values.js'
import type { PumpCommit } from '../../host/pump.js'
import {
  DurableSessionStore,
  type HistoryEntry
} from '../../host/session-store.js'
import { cursor, grok, type SharedEntry } from '../../index.js'
import {
  type ConnectionId,
  type RecordEntry,
  sourceKey
} from '../../keeper/record.js'
import { antigravity } from '../../providers/antigravity/index.js'
import { claude } from '../../providers/claude/index.js'
import { codex } from '../../providers/codex/index.js'
import type {
  AnyProvider as Provider,
  StartInput
} from '../../providers/contract.js'
import { incarnation, sessionId, stdio } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'

type Frame = {
  [K in RecordEntry['kind']]: Omit<
    Extract<RecordEntry, { kind: K }>,
    'stamp'
  > & {
    stamp?: RecordEntry['stamp']
  }
}[RecordEntry['kind']]

const frame = (dir: 'in' | 'out', value: unknown): Frame => ({
  kind: 'bytes',
  connection: stdio,
  opId: null,
  dir,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`)
})
const incoming = (value: unknown) => frame('in', value)
const outgoing = (value: unknown) => frame('out', value)
const declaredTools = {
  hash: '',
  tools: [
    {
      name: 'echo',
      description: 'Echo',
      inputSchema: { type: 'object' },
      schemaVersion: 1
    }
  ]
}
const start = {
  nodeBinary: process.execPath,
  mode: 'new',
  folder: '/work',
  socketRoot: '/tmp/hyper-projection',
  sessionId,
  incarnation,
  settings: {},
  tools: declaredTools
} satisfies StartInput<JsonValue>

const decodeRecords = (jsonl: string): Frame[] =>
  jsonl
    .trim()
    .split('\n')
    .flatMap<Frame>(line => {
      const row = JSON.parse(line) as
        | (Omit<Extract<Frame, { kind: 'bytes' }>, 'bytes' | 'connection'> & {
            bytes: string
            connection?: string
          })
        | (Omit<Extract<Frame, { kind: 'note' }>, 'bytes'> & { bytes: string })
        | Exclude<Frame, { kind: 'bytes' | 'note' }>
        | { kind: 'metadata' }
      switch (row.kind) {
        case 'metadata':
          return []
        case 'bytes':
          return [
            {
              ...row,
              connection: row.connection ?? stdio,
              opId: row.opId ?? null,
              bytes: Buffer.from(row.bytes, 'base64')
            }
          ]
        case 'note':
          return [{ ...row, bytes: Buffer.from(row.bytes, 'base64') }]
        default:
          return [row]
      }
    })

const records = (url: URL): Frame[] => decodeRecords(readFileSync(url, 'utf8'))

const claudePrompt = outgoing({
  kind: 'input',
  message: {
    type: 'user',
    uuid: 'turn-1',
    session_id: '',
    message: { role: 'user', content: 'say hi' },
    parent_tool_use_id: null
  }
})
const claudeCompaction = [
  claudePrompt,
  ...[
    { type: 'system', subtype: 'status', status: 'compacting' },
    { type: 'system', subtype: 'compact_boundary' }
  ].map(message => incoming({ kind: 'message', message }))
]
const acp = (id: string, method: string, params = {}) =>
  outgoing({ jsonrpc: '2.0', id, method, params })
const result = (id: string, result: unknown) =>
  incoming({ jsonrpc: '2.0', id, result })
const update = (update: unknown) =>
  incoming({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'vendor-1', update }
  })
const acpTurn = (session: string, opened: object) => [
  acp('initialize', 'initialize'),
  result('initialize', { protocolVersion: 1 }),
  acp(session, 'session/new', { cwd: '/work', mcpServers: [] }),
  result(session, { sessionId: 'vendor-1', ...opened }),
  acp('command/hello/0', 'session/prompt', {
    sessionId: 'vendor-1',
    prompt: [{ type: 'text', text: 'say hi' }]
  }),
  update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'hi' }
  }),
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 'tool-1',
    kind: 'execute',
    name: 'shell',
    title: 'shell',
    rawInput: { CommandLine: 'pwd' }
  }),
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool-1',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '/work' } }]
  }),
  incoming({
    jsonrpc: '2.0',
    id: 'approval-1',
    method: 'session/request_permission',
    params: {
      sessionId: 'vendor-1',
      toolCall: {
        toolCallId: 'tool-2',
        kind: 'execute',
        title: 'shell',
        rawInput: { CommandLine: 'pwd' }
      },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }]
    }
  }),
  result('command/hello/0', { stopReason: 'end_turn' })
]

const fixtures = (path: string) => {
  const folder = new URL(path, import.meta.url)
  return readdirSync(folder)
    .sort()
    .map(name => ({ name, url: new URL(name, folder) }))
}
const json = <T>(url: URL): T => JSON.parse(readFileSync(url, 'utf8')) as T
// The standalone goal replay has its own manager test.
const codexFixture = fixtures('../../providers/codex/test/fixtures/').filter(
  ({ name }) => name.endsWith('.jsonl') || name.startsWith('helper-')
)
const codexSession = (thread: string) => [
  result('initialize', {}),
  result('thread', { thread: { id: thread } })
]
const codexCompaction = [
  ...codexSession('vendor-1'),
  ...['started', 'completed'].map(action =>
    incoming({
      method: `item/${action}`,
      params: {
        threadId: 'vendor-1',
        item: { type: 'contextCompaction', id: 'compact' }
      }
    })
  ),
  outgoing({
    id: 'limits/read/0',
    method: 'account/rateLimits/read',
    params: {}
  }),
  result('limits/read/0', {
    rateLimits: {
      limitId: 'codex',
      planType: 'pro',
      primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 2000 },
      secondary: null
    },
    ordinaryUsageAllowed: true
  })
]

type Replay = {
  name: string
  source?: string
  provider: Provider
  frames: Frame[]
  input?: StartInput<JsonValue>
}
const replays: Replay[] = [
  ...codexFixture.map(({ name, url }): Replay => {
    if (name.endsWith('.json')) {
      const frames =
        json<
          {
            params: {
              threadId?: string
              turnId?: string
              item?: { type?: string }
            }
          }[]
        >(url)
      const parent = frames.find(
        ({ params }) => params.item?.type === 'collabAgentToolCall'
      )?.params
      if (parent?.threadId === undefined || parent.turnId === undefined)
        throw new Error('Missing parent turn in Codex helper recording')
      return {
        name,
        provider: codex({ clientName: 'Hyper' }),
        frames: [
          incoming({
            method: 'turn/started',
            params: { threadId: parent.threadId, turn: { id: parent.turnId } }
          }),
          ...frames.map(incoming)
        ],
        input: {
          ...start,
          mode: 'continue',
          body: { thread: parent.threadId, settings: {} }
        }
      }
    }
    const frames = records(url)
    if (name.startsWith('04-')) {
      const resume = frames
        .filter(
          (item): item is Extract<Frame, { kind: 'bytes' }> =>
            item.kind === 'bytes' && item.dir === 'out'
        )
        .map(
          item =>
            JSON.parse(item.bytes.toString()) as {
              method?: string
              params?: { threadId?: string }
            }
        )
        .find(item => item.method === 'thread/resume')?.params?.threadId
      if (resume === undefined)
        throw new Error('Missing resume id in Codex recording')
      return {
        name,
        provider: codex({ clientName: 'Hyper' }),
        frames,
        input: {
          ...start,
          mode: 'resume',
          body: null,
          resume: { vendorSessionId: resume }
        }
      }
    }
    return {
      name,
      provider: codex({ clientName: 'Hyper' }),
      frames,
      ...(name.startsWith('06-')
        ? {
            input: {
              ...start,
              mode: 'continue',
              body: { thread: null, settings: {} }
            }
          }
        : {})
    }
  }),
  ...fixtures('../../providers/claude/test/fixtures/projection/').flatMap(
    ({ name, url }) => {
      if (name === 'stop-cut-race.json') {
        const { frames } = json<{
          frames: {
            seq: number
            direction: 'in' | 'out' | 'note'
            frame: unknown
          }[]
        }>(url)
        return [
          {
            name,
            provider: claude({ clientName: 'Hyper' }),
            frames: frames.map(
              ({ seq, direction, frame: value }): Frame => ({
                ...(direction === 'note'
                  ? ({
                      kind: 'note',
                      opId: `fixture-note-${seq}`,
                      bytes: Buffer.from(JSON.stringify(value))
                    } as const)
                  : frame(direction, value)),
                stamp: { seq, wallMs: seq + 1, monoMs: seq, formatVersion: 1 }
              })
            )
          }
        ]
      }
      const fixture = json<{
        provenance: string
        frames?: unknown[]
        cases?: { name: string; frames: unknown[] }[]
      }>(url)
      return fixture.cases === undefined
        ? [
            {
              name,
              source: fixture.provenance,
              provider: claude({ clientName: 'Hyper' }),
              frames: [claudePrompt, ...(fixture.frames ?? []).map(incoming)]
            }
          ]
        : fixture.cases.map(item => ({
            name: `${name}/${item.name}`,
            source: fixture.provenance,
            provider: claude({ clientName: 'Hyper' }),
            frames: [
              claudePrompt,
              ...item.frames.map(message =>
                incoming({ kind: 'message', message })
              )
            ]
          }))
    }
  ),
  ...fixtures('../../providers/cursor/test/fixtures/').flatMap(
    ({ name, url }) => {
      const frames = records(url)
      const first = frames.findIndex(
        item =>
          item.kind === 'bytes' &&
          item.dir === 'out' &&
          JSON.parse(item.bytes.toString()).kind === 'prompt'
      )
      return [
        { name, provider: cursor({ clientName: 'Hyper' }), frames },
        {
          name: 'Cursor synthetic compaction',
          source: 'Synthetic suffix on a recorded Cursor turn',
          provider: cursor({ clientName: 'Hyper' }),
          frames: [
            ...frames.slice(0, first + 1),
            ...['summary-started', 'summary-completed'].map(type =>
              incoming({ kind: 'delta', update: { type } })
            )
          ]
        }
      ]
    }
  ),
  // The other Antigravity recordings are turns, replayed by its own tests.
  ...fixtures('../../providers/antigravity/test/fixtures/')
    .filter(({ name }) => name === 'session-new.json')
    .map(({ name, url }) => ({
      name,
      provider: antigravity({ clientName: 'Hyper' }),
      source: 'Recorded session/new result in a synthetic ACP turn',
      frames: acpTurn('session/new', json<object>(url))
    })),
  {
    name: 'Grok ACP stand-in',
    source: 'Synthetic ACP turn',
    provider: grok({ clientName: 'test' }),
    frames: acpTurn('session', {})
  },
  {
    name: 'Claude synthetic compaction',
    source: 'Synthetic SDK worker frames',
    provider: claude({ clientName: 'Hyper' }),
    frames: claudeCompaction
  },
  {
    name: 'Codex synthetic compaction and limits',
    source: 'Synthetic app-server frames',
    provider: codex({ clientName: 'Hyper' }),
    frames: codexCompaction
  }
]

const replay = ({ provider, frames, input = start }: Replay) => {
  const definition = {
    ...fixtureDefinition(sessionId, incarnation, input.settings, declaredTools),
    providerId: provider.id
  }
  const rows: HistoryEntry<JsonValue>[] = []
  const fold = provider.agent.fold
  let { state } = fold.initial(input)
  frames.forEach((frame, seq) => {
    const stamp = frame.stamp ?? {
      seq,
      wallMs: seq + 1,
      monoMs: seq,
      formatVersion: 1 as const
    }
    const anchorAt = (byteOffset: number) => ({
      incarnation,
      connection:
        frame.kind === 'note'
          ? ('note' as const)
          : 'connection' in frame
            ? (frame.connection as ConnectionId)
            : stdio,
      dir: frame.kind === 'bytes' ? frame.dir : ('note' as const),
      seq: stamp.seq,
      byteOffset
    })
    const step = fold.apply(
      state,
      { ...frame, stamp },
      { incarnation, startByte: 0, anchorAt }
    )
    state = step.state
    const display: PumpCommit<JsonValue>['display'][number][] = []
    for (const output of step.out) {
      if (output.type === 'event' || output.type === 'final')
        display.push({
          ...output,
          event: { ...output.event, at: stamp.wallMs }
        })
      if (output.type !== 'request-opened') continue
      const { what, request } = output
      if (what.kind !== 'approval' && what.kind !== 'question') continue
      const payload = what.kind === 'approval' ? what.subject : what.question
      const fields =
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload)
          ? payload
          : {}
      const event = {
        ...fields,
        ...(what.kind === 'approval'
          ? { type: 'approval.requested' as const, approvalId: request }
          : { type: 'question' as const, questionId: request }),
        ...(what.origin.turnId === null ? {} : { turnId: what.origin.turnId }),
        ...(what.origin.helperId === null
          ? {}
          : { helperId: what.origin.helperId }),
        at: stamp.wallMs
      }
      display.push({
        type: 'event',
        key: sourceKey({
          anchor: anchorAt(0),
          kind: event.type,
          vendorId: request
        }),
        event
      })
    }
    rows.push({
      type: 'batch',
      definition,
      incarnation,
      resume: undefined,
      cursor: { entry: seq, eventIndex: null },
      batch: {
        savedSeq: seq,
        activeTurnId: null,
        ends: [],
        resume: undefined,
        raw: step.out.flatMap(output =>
          output.type === 'raw' ? [{ ...output, at: stamp.wallMs }] : []
        ),
        display
      }
    })
  })
  return rows
}

const compaction = ['compaction.started', 'compaction.finished'] as const
const tool = ['tool.started', 'tool.completed'] as const
const expected: Record<string, readonly SharedEntry['type'][]> = {
  '01-new-thread.jsonl': [
    'turn.started',
    'text.completed',
    'usage',
    'turn.completed'
  ],
  '02-command-approval.jsonl': [
    'turn.started',
    'approval.requested',
    ...tool,
    'usage'
  ],
  '03-interrupt.jsonl': ['turn.started', 'turn.completed'],
  '04-native-resume.jsonl': [
    'turn.started',
    'text.completed',
    'usage',
    'turn.completed'
  ],
  '05-dynamic-tool-wait.jsonl': [
    'turn.started',
    ...tool,
    'reasoning.completed',
    'turn.completed'
  ],
  // A thread notification and an MCP startup update in a single read.
  '06-natural-coalesced-read.jsonl': ['raw', 'notice'],
  'helper-0.177.4.json': ['turn.started', ...tool, 'text.delta'],
  'background-helper.json': [
    'helper.started',
    'tool.started',
    'turn.completed',
    'helper.completed'
  ],
  'background-shell.json': [
    'helper.started',
    'turn.completed',
    'helper.completed'
  ],
  'host-tool.json': ['helper.started', 'tool.started'],
  'permission-cancel.json': ['approval.requested'],
  'question-plan.json': ['question', ...tool, 'plan'],
  'stop-cut-race.json': ['turn.started', 'turn.completed', 'notice'],
  'stream-block-index.json': [
    'reasoning.delta',
    'reasoning.completed',
    'text.delta',
    'text.completed'
  ],
  'tool-events.json': tool,
  'usage.json': ['text.completed', 'usage', 'turn.completed'],
  'real-tool-turn.jsonl': [
    'reasoning.completed',
    ...tool,
    'text.completed',
    'usage',
    'turn.completed'
  ],
  'Cursor synthetic compaction': compaction,
  'session-new.json': [
    'turn.started',
    'text.completed',
    ...tool,
    'approval.requested'
  ],
  'Grok ACP stand-in': [
    'turn.started',
    'text.completed',
    ...tool,
    'approval.requested'
  ],
  'Claude synthetic compaction': compaction,
  'Codex synthetic compaction and limits': [...compaction, 'limits']
}

test.each(
  replays.map(fixture => ({
    ...fixture,
    label: `${fixture.provider.id} ${fixture.name} (${fixture.source ?? 'recorded'})`
  }))
)('$label projects its expected events without schema loss', async fixture => {
  const entries = replay(fixture)
  const definition = entries[0]?.definition
  if (definition === undefined) throw new Error('Empty recording')
  const rejected: string[] = []
  const events = sharedEntries(
    sessionId,
    {
      definition,
      entries,
      resume: undefined,
      historyRevision: entries.length - 1
    },
    true,
    undefined,
    message => rejected.push(message)
  )
  const directory = mkdtempSync(join(testTempRoot(), 'hyper-projection-'))
  const store = DurableSessionStore.create<JsonValue>(directory, definition)
  try {
    for (const row of entries)
      if (row.type === 'batch') await store.commit({ ...row.batch, ends: [] })
    const saved = store.history().map((row, index) => ({
      ...row,
      cursor: { entry: index, eventIndex: null }
    }))
    const persisted = {
      definition,
      entries: saved,
      resume: undefined,
      historyRevision: saved.length - 1
    }
    expect(sharedEntries(sessionId, persisted, true)).toEqual(events)
    const latest = events.findLast(event => event.type === 'turn.completed')
    const turnId = store.historySummary().lastCompletedTurn
    const turnRows = turnId === undefined ? [] : store.turnRows(turnId)
    const indexed = sharedEntries(
      sessionId,
      { ...persisted, entries: [...turnRows] },
      false
    ).findLast(
      event => event.type === 'turn.completed' && event.turnId === turnId
    )
    if (latest === undefined && indexed !== undefined)
      expect(
        store
          .historySummary()
          .projection?.order.pending.some(
            entry => entry.type === 'turn.completed'
          )
      ).toBe(true)
    else expect(indexed).toEqual(latest)
    const withoutRaw = {
      ...persisted,
      entries: store.history(false).map((row, index) => ({
        ...row,
        cursor: { entry: index, eventIndex: null }
      }))
    }
    expect(sharedEntries(sessionId, withoutRaw, false)).toEqual(
      events.filter(event => event.type !== 'raw' || event.issue !== undefined)
    )
    expect(store.historySummary().projection?.since).toEqual(
      events.findLast(event => event.type === 'session.state')?.since
    )
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
  expect(rejected).toEqual([])
  const required =
    expected[
      fixture.name.startsWith('tool-events.json/')
        ? 'tool-events.json'
        : fixture.name
    ]
  if (required === undefined || required.length === 0)
    throw new Error(`Missing expected events for ${fixture.name}`)
  expect(events.map(event => event.type)).toEqual(
    expect.arrayContaining([...required])
  )
  if (fixture.name === '06-natural-coalesced-read.jsonl')
    expect(events.map(event => event.type)).toEqual(['raw', 'raw', 'notice'])
  if (required.includes('compaction.started')) {
    const attempts = events.filter(
      entry =>
        entry.type === 'compaction.started' ||
        entry.type === 'compaction.finished'
    )
    expect(attempts.map(entry => entry.type)).toEqual(compaction)
    expect(new Set(attempts.map(entry => entry.attemptId)).size).toBe(1)
  }
})
