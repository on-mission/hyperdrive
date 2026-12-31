import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { serialize } from 'node:v8'
import { Worker } from 'node:worker_threads'
import { expect, test, vi } from 'vitest'
import type { JsonValue, SessionId } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { Incarnation, RequestId, SourceKey } from '../../keeper/record.js'
import { incarnation, stdio } from '../../test/fake-keeper.js'
import { fakeProvider } from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'
import { createOpenSteers } from '../agent/open-steers.js'
import {
  DurableSessionStore,
  HistoryDecodeError,
  sessionStoreVersion
} from '../session-store.js'

const testSession = 'session' as SessionId

test('slow appends report store spans and extended SQLite errors without saved payloads', () => {
  const directory = mkdtempSync(join(testTempRoot(), 'hyper-write-spans-'))
  let store = DurableSessionStore.create(
    directory,
    {
      sessionId: testSession,
      providerId: 'fake',
      bodyVersion: 1,
      settings: {},
      incarnation,
      declaredTools: { tools: [], hash: 'empty' }
    },
    true
  )
  const report = vi.fn()
  const clock = vi.spyOn(performance, 'now')
  try {
    clock.mockReturnValue(10)
    store.appendHistory(
      'fast',
      [{ id: 'fast', text: 'private fixture contents' }],
      report
    )
    expect(report).not.toHaveBeenCalled()
    let now = 0
    clock.mockImplementation(() => {
      now += 100
      return now
    })
    store.appendHistory(
      'slow',
      [{ id: 'slow', text: 'private fixture contents' }],
      report
    )
    expect(report).toHaveBeenCalledExactlyOnceWith({
      sessionId: testSession,
      message: expect.stringMatching(
        /connectionId=\d+ .*journalMode=persist openMs=.+ beginSqlMs=100\.0 rawInsertMs=0\.0 mainInsertMs=100\.0 lookupInsertMs=100\.0 commitSqlMs=100\.0$/u
      )
    })
    store.close()
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec(
        "CREATE TRIGGER fail_history BEFORE INSERT ON history BEGIN SELECT raise(ABORT, 'private error'); END"
      )
    } finally {
      db.close()
    }
    store = DurableSessionStore.open(directory)
    expect(() =>
      store.appendHistory(
        'failed',
        [{ id: 'failed', text: 'private fixture contents' }],
        report
      )
    ).toThrow()
    expect(report.mock.lastCall?.[0].message).toMatch(
      /sqliteExtendedCode=1811/u
    )
    for (const [message] of report.mock.calls)
      expect(message.message).not.toContain('private')
  } finally {
    clock.mockRestore()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('stores keep their rollback journal between commits', () => {
  const directory = mkdtempSync(join(testTempRoot(), 'hyper-journal-'))
  const store = DurableSessionStore.create(directory, {
    sessionId: 'session' as SessionId,
    providerId: 'fake',
    bodyVersion: 1,
    settings: {},
    incarnation,
    declaredTools: { tools: [], hash: 'empty' }
  })
  try {
    store.appendHistory('first', [
      { type: 'notice', id: 'n', at: 1, message: 'x' }
    ])
    expect(existsSync(join(directory, 'session.sqlite-journal'))).toBe(true)
  } finally {
    store.close()
  }
  const reopened = DurableSessionStore.open(directory)
  try {
    expect(reopened.historyRevision()).toBe(1)
  } finally {
    reopened.close()
  }
})

test('a tool change commits its legacy body and definition while preserving the replay body', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-tools-body-'))
  const provider = fakeProvider()
  const firstTools = { hash: 'old', tools: [] }
  const nextTools = { hash: 'new', tools: [] }
  const store = DurableSessionStore.create<{ tools: string }>(directory, {
    sessionId: testSession,
    providerId: provider.id,
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: firstTools
  })
  try {
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [],
      ends: [
        {
          type: 'turn-ended',
          turnId: 'turn',
          settled: true,
          body: { tools: 'old' },
          replayFrom: { seq: 1, byteOffset: 0 }
        }
      ]
    })
    const batch = {
      savedSeq: 2,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [],
      ends: [],
      hostTools: [
        {
          type: 'host-tools-result' as const,
          commandId: 'change',
          tools: nextTools,
          result: { kind: 'applied' as const }
        }
      ]
    }
    await expect(store.commit(batch)).rejects.toThrow('Provider cannot update')
    expect(store.definition.declaredTools).toEqual(firstTools)
    expect(store.state().savedSeq).toBe(1)
    await store.commit(batch, 1, (_body, tools) => ({ tools: tools.hash }))
    expect(store.definition.declaredTools).toEqual(nextTools)
    expect(store.hostToolsResult('change')?.result).toEqual({ kind: 'applied' })
    expect(store.state().settled).toMatchObject([
      { body: { tools: 'new' }, replayBody: { tools: 'old' } }
    ])
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('an unsupported store version reports both versions and leaves the database unchanged', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-store-'))
  try {
    const file = join(directory, 'session.sqlite')
    const db = new DatabaseSync(file)
    const newer = sessionStoreVersion + 1
    db.exec(`PRAGMA user_version = ${newer}`)
    db.close()

    const original = readFileSync(file)
    expect(() =>
      DurableSessionStore.open(directory, { migrate: true })
    ).toThrow(
      expect.objectContaining({
        constructor: HyperFailure,
        kind: 'hyper-unavailable',
        message: `This folder has session store version ${newer}. This build reads version ${sessionStoreVersion}.`
      })
    )
    expect(readFileSync(file)).toEqual(original)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the durable store reopens cursor, output, settled state and ledger together', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-store-'))
  const bundle = fakeProvider()
  const definition = {
    sessionId: 'session' as SessionId,
    providerId: bundle.id,

    bodyVersion: 1,
    settings: {},
    incarnation,

    declaredTools: { tools: [], hash: 'empty' }
  }
  const displayKey = 'display' as SourceKey
  const rawKey = 'raw' as SourceKey
  const request = 'request' as RequestId
  const command = {
    id: 'command',
    command: { type: 'interrupt' },
    owningTurnId: 'turn',
    writes: [{ connection: stdio, bytes: new Uint8Array([0, 255]) }]
  } as const
  try {
    const first = DurableSessionStore.create<null>(directory, definition)
    try {
      await first.ledger.saveCommand(command)
      await first.ledger.admitTool({
        request,
        state: 'admitted',
        what: {
          kind: 'tool-call',
          origin: { turnId: 'turn', helperId: null, caller: null },
          callId: 'call',
          tool: 'tool',
          schemaVersion: 1,
          input: null
        }
      })
      await first.ledger.dispatchTool(request)
      await first.commit({
        savedSeq: 7,
        activeTurnId: null,
        resume: { vendorSessionId: 'vendor' },
        resumeStatus: 'confirmed',
        display: [
          { type: 'event', key: displayKey, event: { type: 'text', at: 7 } }
        ],
        raw: [{ type: 'raw', key: rawKey, frame: { vendor: true }, at: 7 }],
        ends: [
          {
            type: 'turn-ended',
            turnId: 'turn',
            settled: true,
            body: null,
            replayFrom: { seq: 7, byteOffset: 12 }
          }
        ]
      })
    } finally {
      first.close()
    }
    let second: DurableSessionStore<null> | undefined =
      DurableSessionStore.open<null>(directory)
    try {
      expect(second.definition).toEqual(definition)
      expect(second.pumpStore()).toMatchObject({
        savedSeq: 7,
        replayFrom: { seq: 7, byteOffset: 12 }
      })
      expect(second.pumpStore().shownKeys.has(displayKey)).toBe(true)
      expect(second.pumpStore().rawKeys?.has(rawKey)).toBe(true)
      expect(second.hasCompletedTurn('turn')).toBe(true)
      expect(second.turnKeys()).toEqual(new Set([displayKey]))
      expect(second.state()).toMatchObject({
        resume: { vendorSessionId: 'vendor' },
        resumeStatus: 'confirmed',
        settled: [{ bodyVersion: 1, body: null }]
      })
      expect(second.commits()).toMatchObject([
        {
          savedSeq: 7,
          display: [{ key: displayKey }],
          raw: [{ key: rawKey }]
        }
      ])
      second.close()
      second = undefined
      const db = new DatabaseSync(join(directory, 'session.sqlite'))
      try {
        db.prepare('UPDATE history_raw SET value = ?').run(Buffer.from([0]))
      } finally {
        db.close()
      }
      second = DurableSessionStore.open<null>(directory)
      expect(second.history(false)).toMatchObject([
        { batch: { display: [{ key: displayKey }], raw: [] } }
      ])
      expect(second.history()).toMatchObject([
        {
          batch: { display: [{ key: displayKey }], raw: [] },
          decodeIssues: [
            { part: 'raw', raw: { encoding: 'base64', bytes: 'AA==' } }
          ]
        }
      ])
      second.appendHistory('indexed', [
        {
          type: 'command',
          id: 'indexed',
          commandId: 'selected'
        }
      ])
      second.appendHistory('later', [{ type: 'notice', id: 'later' }])
      second.close()
      second = undefined
      const corrupt = new DatabaseSync(join(directory, 'session.sqlite'))
      try {
        corrupt
          .prepare('UPDATE history SET value = ? WHERE position = 2')
          .run(Buffer.from([255, 16]))
      } finally {
        corrupt.close()
      }
      second = DurableSessionStore.open<null>(directory)
      const history = second.history(false)
      expect(history[1]).toMatchObject({
        cursor: { entry: 2 },
        type: 'batch',
        batch: { display: [] },
        decodeIssues: [
          {
            part: 'row',
            reason: expect.stringContaining('V8 wire format 16'),
            raw: { encoding: 'base64', bytes: '/xA=' }
          }
        ]
      })
      expect(history[2]).toMatchObject({ change: { id: 'later' } })
      expect(() => second!.commandEvents('selected')).toThrow(
        expect.objectContaining({
          constructor: HistoryDecodeError,
          position: 2,
          issue: history[1]?.decodeIssues?.[0]
        })
      )
      expect(await second.ledger.getCommand(command.id)).toEqual(command)
      expect(await second.ledger.readTool(request)).toMatchObject({
        state: 'dispatched'
      })
    } finally {
      second?.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('imported batches keep their original entries and definitions across bindings', () => {
  const directory = mkdtempSync(join(testTempRoot(), 'hyper-import-'))
  const definition = {
    sessionId: 'session' as SessionId,
    providerId: 'fake',
    bodyVersion: 1,
    settings: { model: 'first' },
    incarnation,
    declaredTools: { tools: [], hash: 'empty' }
  }
  const store = DurableSessionStore.create(directory, definition)
  const entries = [
    { type: 'notice', id: 'original-1', at: 5, message: 'first' },
    { type: 'raw', id: 'original-2', at: 9, frame: { text: 'whole' } }
  ]
  try {
    store.setInitialResume({ vendorSessionId: 'first-binding' })
    store.appendHistory('import', entries)
    store.appendHistory('import', entries)
    expect(() => store.appendHistory('import', entries.slice(1))).toThrow(
      'History operation ID already has different input.'
    )
    expect(store.historyRevision()).toBe(2)
    const next = {
      ...definition,
      incarnation: 'replacement' as typeof incarnation,
      settings: { model: 'second' }
    }
    store.beginIncarnation(
      next,
      {
        from: incarnation,
        to: next.incarnation,
        body: null,
        bodyVersion: 1,
        resume: { vendorSessionId: 'second-binding' },
        step: 'old-stopped'
      },
      1
    )
    store.appendHistory('import', [{ type: 'notice', id: 'third', at: 10 }])
    store.markStopped()
    const history = store.history()
    expect(store.historyRevision()).toBe(history.length)
    expect(history).toMatchObject([
      {
        change: entries[0],
        definition,
        resume: { vendorSessionId: 'first-binding' }
      },
      {
        change: entries[1],
        definition,
        resume: { vendorSessionId: 'first-binding' }
      },
      {
        change: { id: 'third', at: 10 },
        definition: next,
        resume: { vendorSessionId: 'second-binding' }
      }
    ])
    expect(store.state().stopped).toBe(true)
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('pending prompt lookup uses saved evidence, scopes the incarnation and reports unreadable rows', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-pending-prompt-'))
  const provider = fakeProvider()
  const definition = {
    sessionId: 'session' as SessionId,
    providerId: provider.id,
    bodyVersion: 1,
    settings: {},
    incarnation,
    declaredTools: { tools: [], hash: 'empty' }
  }
  try {
    const store = DurableSessionStore.create(directory, definition)
    for (const id of ['pending', 'started', 'unreadable'])
      await store.ledger.saveCommand({
        id,
        command: { type: 'prompt', text: id },
        owningTurnId: null,
        writes: [],
        result: { delivery: 'written' }
      })
    await store.commit({
      savedSeq: 1,
      activeTurnId: 'turn',
      resume: undefined,
      display: [],
      raw: [],
      ends: [],
      starts: [{ turnId: 'turn', commandId: 'started' }]
    })
    expect(store.submittedPromptsAwaitingStart()).toEqual({
      pending: ['pending', 'unreadable'],
      unreadable: []
    })
    store.close()
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    db.prepare('UPDATE commands SET value = ? WHERE key = ?').run(
      Buffer.from([255, 1]),
      'unreadable'
    )
    db.close()
    const reopened = DurableSessionStore.open(directory)
    try {
      expect(reopened.submittedPromptsAwaitingStart()).toEqual({
        pending: ['pending'],
        unreadable: ['unreadable']
      })
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('recovering a written prompt is atomic, idempotent, and requires a completed turn', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-recover-prompt-'))
  const definition = {
    sessionId: 'session' as SessionId,
    providerId: fakeProvider().id,
    bodyVersion: 1,
    settings: {},
    incarnation,
    declaredTools: { tools: [], hash: 'empty' }
  }
  type Body = { previousTurn: string; promptTurns: Record<string, string> }
  let store: DurableSessionStore<Body> | undefined = DurableSessionStore.create(
    directory,
    definition
  )
  try {
    for (const id of ['completed', 'unfinished'])
      await store.ledger.saveCommand({
        id,
        command: { type: 'prompt', text: id },
        owningTurnId: null,
        writes: [],
        result: { delivery: 'written' }
      })
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [],
      ends: [
        {
          type: 'turn-ended',
          turnId: 'done',
          settled: true,
          body: {
            previousTurn: 'still-running',
            promptTurns: { 'still-running': 'unfinished' }
          },
          replayFrom: { seq: 1, byteOffset: 0 }
        }
      ]
    })
    const revision = store.historyRevision()
    const latest = store.state().settled.at(-1)?.body
    expect(latest?.promptTurns[latest.previousTurn]).toBe('unfinished')
    expect(store.recoverPromptStart('unfinished', 'still-running')).toBe(false)
    expect(store.promptStart('unfinished')).toBeUndefined()
    store.close()
    store = undefined
    const source = new URL('../session-store.ts', import.meta.url).href
    const crash = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { DurableSessionStore } from ${JSON.stringify(source)};
       const store = DurableSessionStore.open(process.argv[1]);
       store.lookup = () => {
         process.stderr.write('before-crash\\n');
         process.kill(process.pid, 'SIGKILL');
       };
       store.recoverPromptStart('completed', 'done');`,
        directory
      ],
      { encoding: 'utf8' }
    )
    expect(crash.error).toBeUndefined()
    expect(crash.stderr).toContain('before-crash')
    if (process.platform === 'win32') {
      expect(crash.status === 0).toBe(false)
    } else {
      expect(crash.signal).toBe('SIGKILL')
    }
    store = DurableSessionStore.open(directory)
    expect(store.promptStart('completed')).toBeUndefined()
    expect(store.recoverPromptStart('completed', 'done')).toBe(true)
    expect(store.promptStart('completed')).toEqual({ turnId: 'done' })
    store.close()
    store = undefined
    store = DurableSessionStore.open(directory)
    expect(store.recoverPromptStart('completed', 'done')).toBe(true)
    expect(store.promptStart('completed')).toEqual({ turnId: 'done' })
    expect(store.historyRevision()).toBe(revision)
    expect(store.submittedPromptsAwaitingStart().pending).toEqual([
      'unfinished'
    ])
  } finally {
    store?.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a replayed attribution recovers only a written pending prompt against saved Keeper history', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-replay-prompt-'))
  const store = DurableSessionStore.create(directory, {
    sessionId: 'session' as SessionId,
    providerId: fakeProvider().id,
    bodyVersion: 1,
    settings: {},
    incarnation,
    declaredTools: { tools: [], hash: 'empty' }
  })
  try {
    for (const [id, delivery] of [
      ['written', 'written'],
      ['unwritten', 'not-written']
    ] as const)
      await store.ledger.saveCommand({
        id,
        command: { type: 'prompt', text: id },
        owningTurnId: null,
        writes: [],
        result: { delivery }
      })
    await store.commit({
      savedSeq: 8,
      activeTurnId: 'T',
      resume: undefined,
      display: [],
      raw: [],
      ends: []
    })
    const revision = store.historyRevision()
    expect(store.recoverPromptStart('unwritten', 'T', 5)).toBe(false)
    expect(store.recoverPromptStart('written', 'T', 9)).toBe(false)
    expect(store.recoverPromptStart('written', 'T', 5)).toBe(true)
    expect(store.promptStart('written')).toEqual({ turnId: 'T' })
    expect(store.recoverPromptStart('written', 'T', 5)).toBe(true)
    expect(store.historyRevision()).toBe(revision)
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a damaged raw change retains its envelope through every history reader', () => {
  const directory = mkdtempSync(join(testTempRoot(), 'hyper-raw-change-'))
  try {
    let store: DurableSessionStore<JsonValue> | undefined =
      DurableSessionStore.create(directory, {
        sessionId: 'session' as SessionId,
        providerId: 'fake',
        bodyVersion: 1,
        settings: {},
        incarnation,
        declaredTools: { tools: [], hash: 'empty' }
      })
    try {
      const before = store.historyTail()
      const raw = {
        type: 'raw',
        formatVersion: 1,
        sessionId: 'session',
        id: 'raw-change',
        at: 1,
        label: 'stand-in',
        frame: { text: 'fixture output' }
      }
      store.appendHistory('raw-change', [raw])
      store.close()
      store = undefined
      const db = new DatabaseSync(join(directory, 'session.sqlite'))
      try {
        db.prepare('UPDATE history_raw SET value = ? WHERE position = 1').run(
          Buffer.from([0xff, 0x10])
        )
      } finally {
        db.close()
      }
      store = DurableSessionStore.open<JsonValue>(directory)
      store.appendHistory('later', [{ type: 'notice', id: 'later' }])
      for (const entries of [
        store.history(true),
        store.historySince(before, true),
        store.historyRange(0, store.historyRevision(), true)
      ]) {
        expect(entries).toMatchObject([
          {
            type: 'change',
            cursor: { entry: 1, eventIndex: null },
            change: { ...raw, frame: null },
            decodeIssues: [
              { part: 'raw', raw: { encoding: 'base64', bytes: '/xA=' } }
            ]
          },
          { type: 'change', change: { id: 'later' } }
        ])
      }
    } finally {
      store?.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test.each([
  { order: 'receipt before end', boundary: 'new' },
  { order: 'end before receipt', boundary: 'old' }
] as const)('same-commit $order preserves the exact boundary on repeated takeover', async ({
  boundary
}) => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-same-commit-tools-'))
  const old = { hash: 'old', tools: [] }
  const next = { hash: 'new', tools: [] }
  const last = { hash: 'later', tools: [] }
  let store = DurableSessionStore.create<{ tools: string }>(directory, {
    sessionId: 'session' as SessionId,
    providerId: fakeProvider().id,
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: old
  })
  const end = (turnId: string, tools: string, seq: number) => ({
    type: 'turn-ended' as const,
    turnId,
    settled: true as const,
    body: { tools },
    replayFrom: { seq, byteOffset: 0 }
  })
  const report = (tools: typeof old, id: string) => ({
    type: 'host-tools-result' as const,
    commandId: id,
    tools,
    result: { kind: 'applied' as const }
  })
  const batch = (savedSeq: number) => ({
    savedSeq,
    activeTurnId: null,
    resume: undefined,
    display: [],
    raw: []
  })
  try {
    await store.commit({ ...batch(1), ends: [end('earlier', 'old', 1)] })
    await store.commit(
      {
        ...batch(2),
        ends: [end('same-commit', boundary, 2)],
        hostTools: [report(next, 'change')]
      },
      1,
      (_body, tools) => ({ tools: tools.hash })
    )
    expect(store.state().settled).toMatchObject([
      { body: { tools: 'new' }, replayBody: { tools: 'old' } },
      { body: { tools: 'new' }, replayBody: { tools: boundary } }
    ])
    store.close()
    store = DurableSessionStore.open(directory)
    expect(store.state().settled.at(-1)?.replayBody).toEqual({
      tools: boundary
    })
    await store.commit(
      { ...batch(3), ends: [], hostTools: [report(last, 'later')] },
      1,
      (_body, tools) => ({ tools: tools.hash })
    )
    store.close()
    store = DurableSessionStore.open(directory)
    expect(store.state().settled).toMatchObject([
      { body: { tools: 'later' }, replayBody: { tools: 'old' } },
      { body: { tools: 'later' }, replayBody: { tools: boundary } }
    ])
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('opening a session store waits for a brief SQLite writer lock', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-store-lock-'))
  const bundle = fakeProvider()
  const definition = {
    sessionId: 'session' as SessionId,
    providerId: bundle.id,

    bodyVersion: 1,
    settings: {},
    incarnation,

    declaredTools: { tools: [], hash: 'empty' }
  }
  try {
    DurableSessionStore.create(directory, definition).close()
    const writer = new Worker(
      `
        const { parentPort, workerData } = require('node:worker_threads')
        const { DatabaseSync } = require('node:sqlite')
        const db = new DatabaseSync(workerData)
        db.exec('BEGIN EXCLUSIVE')
        parentPort.postMessage('locked')
        setTimeout(() => {
          db.exec('COMMIT')
          db.close()
        }, 150)
      `,
      { eval: true, workerData: join(directory, 'session.sqlite') }
    )
    const exited = once(writer, 'exit')
    void exited.catch(() => undefined)
    try {
      expect(await once(writer, 'message')).toEqual(['locked'])
      const store = DurableSessionStore.open(directory)
      try {
        expect(store.definition).toEqual(definition)
      } finally {
        store.close()
      }
      expect(await exited).toEqual([0])
    } finally {
      await writer.terminate()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('first-turn live tool changes retain the launch list for replay across reopen', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-first-turn-tools-'))
  const first = { hash: 'alpha', tools: [] }
  const second = { hash: 'bravo', tools: [] }
  let store = DurableSessionStore.create<null>(directory, {
    sessionId: 'session' as SessionId,
    providerId: fakeProvider().id,
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: first
  })
  try {
    store.recordAgentLaunch(2)
    for (const [index, tools] of [second].entries()) {
      await store.commit(
        {
          savedSeq: index + 1,
          activeTurnId: 'first-turn',
          resume: undefined,
          display: [],
          raw: [],
          ends: [],
          hostTools: [
            {
              type: 'host-tools-result',
              commandId: `change-${index}`,
              tools,
              result: { kind: 'applied' }
            }
          ]
        },
        1,
        body => body
      )
    }
    expect(store.definition.declaredTools).toEqual(second)
    store.close()
    store = DurableSessionStore.open<null>(directory)
    expect(store.definition).toMatchObject({
      declaredTools: second,
      launchTools: first
    })
    store.recordAgentLaunch(2)
    expect(Reflect.get(store.definition, 'launchTools')).toBeUndefined()
    await store.commit(
      {
        savedSeq: 3,
        activeTurnId: 'next-process-turn',
        resume: undefined,
        display: [],
        raw: [],
        ends: [],
        hostTools: [
          {
            type: 'host-tools-result',
            commandId: 'new-process-change',
            tools: first,
            result: { kind: 'applied' }
          }
        ]
      },
      1,
      body => body
    )
    expect(store.definition).toMatchObject({
      declaredTools: first,
      launchTools: second
    })
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a completed commit retains an unconfirmed steer without running effects', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-unconfirmed-'))
  const definition = {
    sessionId: testSession,
    providerId: 'fake',
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  }
  let store = DurableSessionStore.create<null>(directory, definition)
  try {
    await store.ledger.saveCommand({
      id: 'private',
      messageId: 'message',
      command: { type: 'steer', text: 'saved' },
      owningTurnId: 'turn',
      writes: [],
      result: { delivery: 'written', steer: 'accepted' }
    })
    await store.commit({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [],
      ends: [],
      unconfirmedSteers: ['private']
    })
    store.close()
    store = DurableSessionStore.open<null>(directory)
    expect(store.userMessage('private')?.display).toMatchObject([
      {
        event: {
          type: 'message.user',
          messageId: 'message',
          text: 'saved',
          unconfirmed: true
        }
      },
      {
        event: {
          type: 'message.resolved',
          messageId: 'message',
          outcome: 'unknown'
        }
      }
    ])
    expect(store.confirmedMessage('private')).toBe(false)
    expect(store.messageArrived('private')).toBe(false)
    const delivered = store.deliverSteer('private')
    expect(delivered?.display).toMatchObject([
      { event: { type: 'message.resolved', outcome: 'delivered' } }
    ])
    expect(store.confirmedMessage('private')).toBe(true)
    expect(store.messageArrived('private')).toBe(true)
    expect(store.deliverSteer('private')).toBeUndefined()
    await store.commit({
      savedSeq: 2,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [],
      ends: [],
      unconfirmedSteers: ['private']
    })
    expect(
      store
        .history(false)
        .flatMap(row => (row.type === 'batch' ? row.batch.display : []))
        .filter(
          item => item.type === 'event' && item.event.type === 'message.user'
        )
    ).toHaveLength(1)
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('replayed Stop consults the saved acceptance before replayed effects drain', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-replay-steer-'))
  const store = DurableSessionStore.create<null>(directory, {
    sessionId: testSession,
    providerId: 'fake',
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  })
  try {
    const cases: Array<[string, 'accepted' | 'missed']> = [
      ['accepted', 'accepted'],
      ['missed', 'missed']
    ]
    for (const [id, steer] of cases)
      await store.ledger.saveCommand({
        id,
        command: { type: 'steer', text: id },
        owningTurnId: 'turn',
        writes: [],
        result: { delivery: 'written', steer }
      })
    const steers = createOpenSteers({
      hasCompletedTurn: () => true,
      mayStaySilent: true
    })
    // The outbound write was trimmed; observing the replayed acceptance
    // recovers the steer before the queued effects drain.
    for (const id of ['accepted', 'missed']) {
      const turn = store.acceptedSteerTurn(id)
      if (turn !== undefined) steers.submitted(id, turn)
    }
    // In a catch-up, the acceptance is still in the pump's effects queue here.
    for (const id of steers.stopIntent('stop')) store.unconfirmedSteer(id)
    steers.accepted('accepted')
    expect(store.userMessage('accepted')?.display).toMatchObject([
      { event: { type: 'message.user', unconfirmed: true } },
      { event: { type: 'message.resolved', outcome: 'unknown' } }
    ])
    expect(store.userMessage('missed')).toBeUndefined()
    expect(store.unconfirmedSteer('accepted')).toBeUndefined()
    expect(
      store
        .history(false)
        .flatMap(row => (row.type === 'batch' ? row.batch.display : []))
        .filter(
          item => item.type === 'event' && item.event.type === 'message.user'
        )
    ).toHaveLength(1)
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a delivered message records its metadata and kind on message.user', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-user-metadata-'))
  const provider = fakeProvider()
  const store = DurableSessionStore.create(directory, {
    sessionId: 'session' as SessionId,
    providerId: provider.id,
    bodyVersion: 1,
    settings: {},
    incarnation,
    declaredTools: { tools: [], hash: 'empty' }
  })
  try {
    await store.ledger.saveCommand({
      id: 'sent',
      command: {
        type: 'prompt',
        text: 'status',
        metadata: { a: 1 },
        kind: 'system'
      },
      owningTurnId: null,
      writes: [],
      result: { delivery: 'written' }
    })
    expect(store.userMessage('sent')?.display[0]).toMatchObject({
      event: {
        type: 'message.user',
        text: 'status',
        metadata: { a: 1 },
        kind: 'system'
      }
    })
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a view reuses an archived store until its file is replaced or the promotion changes', async () => {
  const { createSessionFiles } = await import('../files/session-files.js')
  const { savedSnapshot } = await import('../files/session-snapshot.js')
  const { vi } = await import('vitest')
  const directory = mkdtempSync(join(tmpdir(), 'hyper-past-view-'))
  const files = createSessionFiles({ sessionsRoot: directory })
  const definition = {
    sessionId: testSession,
    providerId: 'fake',
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  }
  const archived = 'archived' as Incarnation
  const open = vi.spyOn(files, 'open')
  const promote = (from: Incarnation, to: Incarnation) => {
    const next = { ...definition, incarnation: to }
    DurableSessionStore.create(files.incarnation(testSession, to), next).close()
    files.withIndex(testSession, index =>
      files.promoteReplacement(
        index,
        {
          input: {
            sessionId: testSession,
            operationId: to,
            expected: { incarnation: from, historyRevision: 0 },
            mode: { kind: 'fresh' },
            historyChange: null
          },
          definition: next,
          result: { from, to, status: 'confirmed' },
          step: 'committed'
        },
        0,
        false
      )
    )
  }
  try {
    DurableSessionStore.create(files.root(testSession), definition).close()
    promote(incarnation, archived)
    const previous = DurableSessionStore.open(
      files.incarnation(testSession, archived)
    )
    try {
      await previous.commit({
        savedSeq: 1,
        activeTurnId: null,
        resume: { vendorSessionId: 'archived-vendor' },
        display: [
          {
            type: 'event',
            key: 'archived-start' as SourceKey,
            event: {
              type: 'session.started',
              provider: 'fake',
              at: 42,
              model: 'old',
              folder: '/old'
            }
          }
        ],
        raw: [],
        ends: []
      })
    } finally {
      previous.close()
    }
    const active = 'active' as Incarnation
    promote(archived, active)

    const cold = savedSnapshot(files, testSession, true)
    expect(cold.start).toEqual({ at: 42, model: 'old', folder: '/old' })
    expect(cold.pastVendorSessionIds).toEqual(['archived-vendor'])
    expect(open.mock.calls).toEqual([[testSession, archived]])
    open.mockClear()
    expect(savedSnapshot(files, testSession, true)).toEqual(cold)
    expect(open).not.toHaveBeenCalled()

    const archivedPath = join(
      files.incarnation(testSession, archived),
      'session.sqlite'
    )
    const replacementPath = join(directory, 'replacement.sqlite')
    copyFileSync(archivedPath, replacementPath)
    renameSync(replacementPath, archivedPath)
    expect(savedSnapshot(files, testSession, true)).toEqual(cold)
    expect(open.mock.calls).toEqual([[testSession, archived]])
    open.mockClear()

    promote(active, 'next' as Incarnation)
    expect(
      savedSnapshot(files, testSession, true).pastVendorSessionIds
    ).toEqual(['archived-vendor'])
    expect(open.mock.calls).toEqual([
      [testSession, archived],
      [testSession, active]
    ])
  } finally {
    open.mockRestore()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a past view bypasses the cache while commits live in a WAL', async () => {
  const { createSessionFiles } = await import('../files/session-files.js')
  const directory = mkdtempSync(join(tmpdir(), 'hyper-past-view-wal-'))
  const files = createSessionFiles({ sessionsRoot: directory })
  const archived = files.incarnation(testSession, incarnation)
  const path = join(archived, 'session.sqlite')
  try {
    DurableSessionStore.create(archived, {
      sessionId: testSession,
      providerId: 'fake',
      incarnation,
      bodyVersion: 1,
      settings: {},
      declaredTools: { tools: [], hash: 'empty' }
    }).close()
    const setup = new DatabaseSync(path)
    try {
      setup.exec('PRAGMA journal_mode = WAL')
    } finally {
      setup.close()
    }
    const readVendor = () =>
      files.readPastView(testSession, incarnation, () => {
        const store = files.open(testSession, incarnation)
        try {
          return {
            bindings: store.savedBindings(),
            summary: {
              start: undefined,
              forkedFrom: undefined,
              since: undefined
            }
          }
        } finally {
          store.close()
        }
      })?.bindings?.[0]?.resume?.vendorSessionId

    expect(readVendor()).toBeUndefined()
    expect(existsSync(`${path}-wal`)).toBe(false)
    const original = statSync(path)
    const writer = new DatabaseSync(path)
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0')
      const save = writer.prepare('UPDATE state SET resume = ?')
      save.run(serialize({ vendorSessionId: 'first' }))
      expect(existsSync(`${path}-wal`)).toBe(true)
      expect(statSync(path)).toMatchObject({
        mtimeMs: original.mtimeMs,
        size: original.size
      })
      expect(readVendor()).toBe('first')
      save.run(serialize({ vendorSessionId: 'second' }))
      expect(readVendor()).toBe('second')
    } finally {
      writer.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a snapshot reports an unreadable old incarnation and keeps the current view', async () => {
  const { createSessionFiles } = await import('../files/session-files.js')
  const { savedSnapshot } = await import('../files/session-snapshot.js')
  const { vi } = await import('vitest')
  const directory = mkdtempSync(join(tmpdir(), 'hyper-snapshot-'))
  const definition = {
    sessionId: testSession,
    providerId: 'fake',
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  }
  const index = DurableSessionStore.create(join(directory, 'index'), definition)
  const current = DurableSessionStore.create(
    join(directory, 'current'),
    definition
  )
  const previous = DurableSessionStore.create(
    join(directory, 'previous'),
    definition
  )
  const reports: string[] = []
  const files = createSessionFiles({
    sessionsRoot: directory,
    report: message => reports.push(message)
  })
  try {
    vi.spyOn(files, 'openActive').mockReturnValue({
      index,
      store: current,
      promotion: undefined,
      close() {}
    })
    vi.spyOn(index, 'replacements').mockReturnValue([
      {
        input: {
          sessionId: testSession,
          operationId: 'replace',
          expected: { incarnation, historyRevision: 0 },
          mode: { kind: 'fresh' },
          historyChange: null
        },
        definition,
        result: { from: incarnation, to: incarnation, status: 'confirmed' },
        step: 'committed'
      }
    ])
    vi.spyOn(files, 'open').mockImplementation(() => {
      throw new Error('old store unreadable')
    })
    expect(savedSnapshot(files, testSession, true).definition).toEqual(
      definition
    )
    expect(reports).toEqual([
      expect.stringContaining(
        'fake-incarnation could not be read. Error: old store unreadable'
      )
    ])
    vi.spyOn(previous, 'close').mockImplementation(() => {})
    vi.spyOn(files, 'open').mockReturnValue(previous)
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    vi.spyOn(previous, 'savedBindings').mockImplementation(() => {
      clock += 7
      return [{ definition, resume: { vendorSessionId: 'old-vendor' } }]
    })
    vi.spyOn(previous, 'historySummary').mockImplementation(() => {
      clock += 100
      throw new Error('summary unreadable')
    })
    const timing = {
      openActive: 0,
      state: 0,
      snapshotState: 0,
      historySummary: 0,
      pastIncarnations: 0,
      pastStoresOpened: 0,
      savedBindings: 0,
      heldDeferred: 0,
      close: 0
    }
    reports.length = 0
    expect(
      savedSnapshot(files, testSession, true, timing).pastVendorSessionIds
    ).toContain('old-vendor')
    expect(reports).toEqual([expect.stringContaining('summary unreadable')])
    expect(timing).toMatchObject({
      pastIncarnations: 107,
      pastStoresOpened: 1,
      savedBindings: 7,
      historySummary: 100
    })

    vi.spyOn(previous, 'savedBindings').mockImplementation(() => {
      throw new Error('bindings unreadable')
    })
    vi.spyOn(previous, 'historySummary').mockReturnValue({
      start: { at: 42, model: 'old', folder: '/old' }
    })
    reports.length = 0
    expect(savedSnapshot(files, testSession, true).start).toEqual({
      at: 42,
      model: 'old',
      folder: '/old'
    })
    expect(reports).toEqual([expect.stringContaining('bindings unreadable')])
    vi.spyOn(files, 'openActive').mockImplementation(() => {
      throw new Error('current store unreadable')
    })
    expect(() => savedSnapshot(files, testSession, true)).toThrow(
      'current store unreadable'
    )
  } finally {
    vi.restoreAllMocks()
    index.close()
    current.close()
    previous.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
