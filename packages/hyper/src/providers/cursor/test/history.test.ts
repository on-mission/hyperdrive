import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  cursorHistory,
  readCursorScratchHistory,
  readCursorStore
} from '../history.js'

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cursor-history-'))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const usage = (input: number) =>
  JSON.stringify({
    inputTokens: input,
    outputTokens: 30,
    cacheReadTokens: 60,
    cacheWriteTokens: 4,
    totalTokens: input + 30,
    reasoningTokens: 9
  })

const store = async (rows: (string | null)[][]) => {
  const folder = join(
    home,
    '.cursor',
    'projects',
    'work-demo',
    'sdk-agent-store',
    'a1b2'
  )
  await mkdir(folder, { recursive: true })
  const db = new DatabaseSync(join(folder, 'index.db'))
  db.exec(
    'CREATE TABLE runs (run_id TEXT, agent_id TEXT, model TEXT, model_params_json TEXT, usage_json TEXT, finished_at TEXT, updated_at TEXT, created_at TEXT)'
  )
  const insert = db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (const row of rows) insert.run(...row)
  db.close()
}

const read = () => {
  const { readRecords } = cursorHistory({ home })
  if (readRecords === undefined) throw new Error('No record reader')
  return readRecords({ signal: new AbortController().signal })
}

test('reads a record per run with usage, read-only', async () => {
  await store([
    [
      'run-1',
      'agent-one',
      'composer-2.5',
      '[{"id":"fast","value":"true"}]',
      usage(100),
      '2026-12-20T10:00:00.000Z',
      '2026-12-20T10:00:01.000Z',
      '2026-12-20T09:59:00.000Z'
    ],
    [
      'run-2',
      'agent-one',
      'claude-opus-5-5',
      null,
      usage(200),
      null,
      '2026-12-20T11:00:00.000Z',
      '2026-12-20T10:58:00.000Z'
    ],
    ['run-3', 'agent-one', 'grok-4.7', null, null, null, null, null],
    ['run-4', 'agent-two', 'grok-4.7', null, '{"bad":1}', null, null, null]
  ])

  const { records, sources } = await read()

  expect(records).toEqual([
    {
      timestampMs: Date.parse('2026-12-20T10:00:00.000Z'),
      model: 'composer-2.5',
      vendorSessionId: 'agent-one',
      parentVendorSessionId: null,
      tokens: {
        input: 100,
        cachedRead: 60,
        cacheCreation: 4,
        cacheCreationExtended: null,
        output: 30,
        reasoning: 9
      },
      speed: 'fast',
      priced: false,
      dedupeKey: 'cursor:run-1'
    },
    expect.objectContaining({
      timestampMs: Date.parse('2026-12-20T11:00:00.000Z'),
      speed: null,
      dedupeKey: 'cursor:run-2'
    })
  ])
  expect(sources[0]).toMatchObject({
    provider: 'cursor',
    found: true,
    files: 1,
    malformed: 1,
    failedFiles: 0
  })
})

const manyRuns = (count: number) =>
  Array.from({ length: count }, (_, index) => [
    `run-${index}`,
    'agent-one',
    'composer-2.5',
    null,
    // Runs without usage sit between the counted ones.
    index % 5 === 0 ? null : usage(100 + index),
    '2026-12-20T10:00:00.000Z',
    null,
    null
  ])

test('reads every run of a store longer than a page once', async () => {
  const rows = manyRuns(1000)
  await store(rows)
  const { records } = await read()
  expect(records.map(record => record.dedupeKey)).toEqual(
    rows.filter(row => row[4] !== null).map(row => `cursor:${row[0]}`)
  )
}, 240_000)

test('other work runs between pages, and can cancel the read', async () => {
  await store(manyRuns(1000))
  const path = join(
    home,
    '.cursor/projects/work-demo/sdk-agent-store/a1b2/index.db'
  )
  const stop = new AbortController()
  setImmediate(() => stop.abort())
  await expect(readCursorStore(path, stop.signal)).rejects.toMatchObject({
    kind: 'cancelled'
  })
}, 240_000)

test('a missing home reads nothing', async () => {
  const { records, sources } = await read()
  expect(records).toEqual([])
  expect(sources[0]).toMatchObject({ found: false, files: 0 })
})

test('reads a run committed only to the write-ahead log', async () => {
  const folder = join(home, '.cursor', 'projects', 'p', 'sdk-agent-store', 's')
  await mkdir(folder, { recursive: true })
  const path = join(folder, 'index.db')
  const writer = new DatabaseSync(path)
  try {
    writer.exec('PRAGMA journal_mode = WAL')
    writer.exec('PRAGMA wal_autocheckpoint = 0')
    writer.exec(
      'CREATE TABLE runs (run_id TEXT, agent_id TEXT, model TEXT, model_params_json TEXT, usage_json TEXT, finished_at TEXT, updated_at TEXT, created_at TEXT)'
    )
    writer
      .prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'run-wal',
        'agent-wal',
        'composer-2.5',
        null,
        usage(10),
        '2026-12-20T10:00:00.000Z',
        null,
        null
      )
    expect((await stat(`${path}-wal`)).size).toBeGreaterThan(0)
    const { records } = await read()
    expect(records.map(record => record.dedupeKey)).toEqual(['cursor:run-wal'])
  } finally {
    writer.close()
  }
})

const scratchStore = async (name: string, agents: string[]) => {
  const folder = join(
    home,
    '.cursor',
    'projects',
    'work-demo-app',
    'sdk-agent-store',
    name
  )
  await mkdir(folder, { recursive: true })
  const db = new DatabaseSync(join(folder, 'index.db'))
  db.exec('CREATE TABLE agents (agent_id TEXT)')
  db.exec(
    'CREATE TABLE runs (run_id TEXT, agent_id TEXT, model TEXT, model_params_json TEXT, usage_json TEXT, finished_at TEXT, updated_at TEXT, created_at TEXT)'
  )
  for (const agent of agents) {
    db.prepare('INSERT INTO agents VALUES (?)').run(agent)
    db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      `run-${agent}`,
      agent,
      'composer-2.5',
      null,
      usage(10),
      '2026-12-20T10:00:00.000Z',
      null,
      null
    )
  }
  db.close()
  return folder
}

test('reads one scratch agent from the one store that holds it', async () => {
  const cwd = '/work/demo app'
  await scratchStore('c3d4', ['agent-scratch', 'agent-other'])
  await scratchStore('e5f6', ['agent-unrelated'])
  // An unrelated store that cannot be opened does not block the read.
  const broken = join(
    home,
    '.cursor',
    'projects',
    'work-demo-app',
    'sdk-agent-store',
    'bad'
  )
  await mkdir(broken, { recursive: true })
  await writeFile(join(broken, 'index.db'), 'not a database')
  const signal = new AbortController().signal
  const records = await readCursorScratchHistory(
    { home },
    { agentId: 'agent-scratch', cwd },
    signal
  )
  expect(records.map(record => record.dedupeKey)).toEqual([
    'cursor:run-agent-scratch'
  ])
})

test('keeps a scratch agent no store holds', async () => {
  await scratchStore('c3d4', ['agent-other'])
  await expect(
    readCursorScratchHistory(
      { home },
      { agentId: 'agent-missing', cwd: '/work/demo app' },
      new AbortController().signal
    )
  ).rejects.toThrow(
    "Cursor could not find the scratch conversation's usage record. Its conversation was kept."
  )
})

test('a found scratch agent with no usage reads empty', async () => {
  const folder = await scratchStore('c3d4', [])
  const db = new DatabaseSync(join(folder, 'index.db'))
  db.prepare('INSERT INTO agents VALUES (?)').run('agent-idle')
  db.close()
  await expect(
    readCursorScratchHistory(
      { home },
      { agentId: 'agent-idle', cwd: '/work/demo app' },
      new AbortController().signal
    )
  ).resolves.toEqual([])
})

test('keeps a scratch agent whose store has no runs table', async () => {
  const folder = join(
    home,
    '.cursor',
    'projects',
    'work-demo-app',
    'sdk-agent-store',
    'c3d4'
  )
  await mkdir(folder, { recursive: true })
  const db = new DatabaseSync(join(folder, 'index.db'))
  db.exec('CREATE TABLE agents (agent_id TEXT)')
  db.prepare('INSERT INTO agents VALUES (?)').run('agent-scratch')
  db.close()
  await expect(
    readCursorScratchHistory(
      { home },
      { agentId: 'agent-scratch', cwd: '/work/demo app' },
      new AbortController().signal
    )
  ).rejects.toThrow(
    'The Cursor scratch usage history is incomplete. Its conversation was kept.'
  )
})
