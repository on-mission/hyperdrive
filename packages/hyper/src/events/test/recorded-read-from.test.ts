import { readFileSync } from 'node:fs'
import { deserialize, serialize } from 'node:v8'
import { expect, test } from 'vitest'
import { projectHistory } from '../../conversation/history.js'
import { TurnIndex } from '../../conversation/turn-index.js'
import type { RecordEntry } from '../../keeper/record.js'
import { antigravity } from '../../providers/antigravity/index.js'
import { claude } from '../../providers/claude/index.js'
import { codex } from '../../providers/codex/index.js'
import type { Provider } from '../../providers/contract.js'
import { cursor } from '../../providers/cursor/index.js'
import { grok } from '../../providers/grok-cli/index.js'
import { incarnation, sessionId, stdio } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import type { JsonValue } from '../json.js'
import { createSharedProjection, sharedEntries } from '../projection.js'
import { projectReaderCache, readerCacheVersion } from '../reader-cache.js'
import { compareRecentParts } from './recent-exactness.js'

type History = Parameters<typeof sharedEntries>[1]
type Frame = { dir: 'in' | 'out'; bytes: Buffer }
const definition = fixtureDefinition(
  sessionId,
  incarnation,
  {},
  { hash: '', tools: [] }
)
const lines = (path: string) =>
  readFileSync(new URL(path, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line)) as Record<string, unknown>[]
const cases = [
  {
    name: 'claude',
    provider: claude({ clientName: 'Hyper' }),
    frames: () => [
      {
        dir: 'out' as const,
        bytes: Buffer.from(
          JSON.stringify({ kind: 'input', message: { uuid: 'turn-1' } }) + '\n'
        )
      },
      ...(
        JSON.parse(
          readFileSync(
            new URL(
              '../../providers/claude/test/fixtures/projection/host-tool.json',
              import.meta.url
            ),
            'utf8'
          )
        ) as { frames: unknown[] }
      ).frames.map(frame => ({
        dir: 'in' as const,
        bytes: Buffer.from(JSON.stringify(frame) + '\n')
      }))
    ]
  },
  {
    name: 'codex',
    provider: codex({ clientName: 'Hyper' }),
    frames: () =>
      lines('../../providers/codex/test/fixtures/01-new-thread.jsonl')
        .filter(row => row['kind'] === 'bytes')
        .map(row => ({
          dir: row['dir'] as Frame['dir'],
          bytes: Buffer.from(String(row['bytes']), 'base64')
        }))
  },
  {
    name: 'cursor',
    provider: cursor({ clientName: 'Hyper' }),
    frames: () =>
      lines('../../providers/cursor/test/fixtures/real-tool-turn.jsonl')
        .filter(row => row['kind'] === 'bytes')
        .map(row => ({
          dir: row['dir'] as Frame['dir'],
          bytes: Buffer.from(String(row['bytes']), 'base64')
        }))
  },
  {
    name: 'antigravity',
    provider: antigravity({ clientName: 'Hyper' }),
    frames: () =>
      lines('../../providers/antigravity/test/live-host-tool.jsonl').map(
        row => ({
          dir: row['dir'] as Frame['dir'],
          bytes: Buffer.from(JSON.stringify(row['frame']) + '\n')
        })
      )
  },
  {
    name: 'grok',
    provider: grok({ clientName: 'fixture' }),
    frames: () =>
      lines('../../providers/grok-cli/test/fixtures/helper-one.jsonl')
        .filter(row => typeof row['line'] === 'string')
        .map(row => ({
          dir: row['dir'] as Frame['dir'],
          bytes: Buffer.from(String(row['line']) + '\n')
        }))
  }
]

test.each(cases)('$name recorded fold output compares at every public ID', ({
  provider,
  frames
}) => {
  const bundle = provider as unknown as Provider<unknown, JsonValue>
  let state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    sessionId,
    incarnation,
    folder: '/work',
    settings: { model: 'fixture' },
    tools: { hash: '', tools: [] }
  }).state
  const rows = frames().map((frame, index) => {
    const seq = index + 1
    const entry: RecordEntry = {
      kind: 'bytes',
      dir: frame.dir,
      connection: stdio,
      opId: null,
      bytes: frame.bytes,
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const result = bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: frame.dir,
        seq,
        byteOffset
      })
    })
    state = result.state
    return {
      type: 'batch' as const,
      cursor: { entry: seq, eventIndex: null },
      incarnation,
      definition,
      resume: undefined,
      batch: {
        savedSeq: seq,
        activeTurnId: null,
        resume: undefined,
        ends: [],
        starts: result.out.flatMap(item =>
          item.type === 'turn-started'
            ? [
                {
                  turnId: item.turnId,
                  ...(item.commandId === undefined
                    ? {}
                    : { commandId: item.commandId })
                }
              ]
            : []
        ),
        display: result.out.flatMap(item =>
          item.type === 'event'
            ? [
                {
                  type: 'event' as const,
                  key: item.key,
                  event: { ...item.event, at: seq }
                }
              ]
            : []
        ),
        raw: result.out.flatMap(item =>
          item.type === 'raw'
            ? [
                {
                  type: 'raw' as const,
                  key: item.key,
                  frame: item.frame,
                  at: seq,
                  ...(item.label === undefined ? {} : { label: item.label })
                }
              ]
            : []
        )
      }
    }
  })
  const history = {
    definition,
    resume: undefined,
    historyRevision: rows.length,
    entries: rows
  } as History
  const all = sharedEntries(sessionId, history, true)
  const saved = projectHistory(sessionId, history).entries
  const items = TurnIndex.build(saved).items.map(({ item }) => item.id)
  const expected = saved.filter(
    entry =>
      entry.type === 'message.user' ||
      (entry.type === 'text.completed' && entry.helperId === undefined) ||
      entry.type === 'question' ||
      entry.type === 'question.answered' ||
      entry.type === 'approval.requested' ||
      entry.type === 'approval.resolved'
  )
  for (const entry of expected)
    expect(items.filter(id => id === entry.id)).toHaveLength(1)
  compareRecentParts(sessionId, history)
  expect(all.length).toBeGreaterThan(0)
  expect(
    all.filter(entry => entry.type !== 'raw' || entry.issue !== undefined)
  ).toEqual(sharedEntries(sessionId, history, false))
  let usedCache = 0
  for (let position = 0; position <= rows.length; position++) {
    const first = createSharedProjection(sessionId)
    const before = first({ ...history, entries: rows.slice(0, position) }, true)
    const saved = deserialize(serialize(first.checkpoint()))
    const restored = createSharedProjection(
      sessionId,
      undefined,
      undefined,
      undefined,
      saved
    )
    const after = restored({ ...history, entries: rows.slice(position) }, true)
    const combined = [...before, ...after]
    const anchor = before.at(-1)
    if (anchor !== undefined) {
      const cached = projectReaderCache({
        cache: {
          version: readerCacheVersion,
          sessionId,
          tail: { incarnation, position, entry: position },
          anchor,
          projection: saved
        },
        sessionId,
        after: anchor.id,
        history: { ...history, entries: rows.slice(position) }
      })
      expect(cached).toBeDefined()
      expect(cached!.entries.slice(1)).toEqual(
        all.slice(all.findLastIndex(entry => entry.id === anchor.id) + 1)
      )
      usedCache++
    }
    expect(combined).toEqual(all)
    expect(
      combined.filter(
        entry => entry.type !== 'raw' || entry.issue !== undefined
      )
    ).toEqual(
      all.filter(entry => entry.type !== 'raw' || entry.issue !== undefined)
    )
  }
  expect(usedCache).toBeGreaterThan(0)
})
