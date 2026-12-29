import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { deserialize, serialize } from 'node:v8'
import { expect, inject, onTestFinished, test, vi } from 'vitest'
import type { SharedEntry } from '../../events/schema.js'
import type { SessionId } from '../../events/values.js'
import * as keeperClient from '../../keeper/client.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../keeper/record.js'
import { grok } from '../../providers/grok-cli/index.js'
import { grokProviderId } from '../../providers/grok-cli/provider-id.js'
import type { Body } from '../../providers/grok-cli/state.js'
import {
  incarnation as fakeIncarnation,
  stdio,
  stdioChannel
} from '../../test/fake-keeper.js'
import { fakeProvider, fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'
import { createSessionFiles } from '../files/session-files.js'
import * as keeperHost from '../host.js'
import { chunkedRawHistory, RawHistoryCodec } from '../raw-history-codec.js'
import { decodeSavedValue, encodeSavedValue } from '../saved-value.js'
import { DurableSessionStore, sessionStoreVersion } from '../session-store.js'
import { antigravityFinishedCalls } from '../store-migrations/6-antigravity-finished-calls.js'
import { questionShape } from '../store-migrations/7-question-shape.js'
import { repairGrokFinishedTools } from '../store-migrations/11-grok-finished-tools.js'
import { migrateStore, storeSession } from '../store-migrations/index.js'
import {
  type StoreMigrationProgress,
  storePaths,
  storesToMigrate
} from '../store-migrations/stores.js'
import { encodeLike } from '../store-migrations/values.js'
import { publicReplayDisplay } from './public-replay.fixture-provider.js'

const keeperBinary = inject('hyperKeeperBinary')
const fixture = fileURLToPath(new URL('./fixtures/store-v3', import.meta.url))

const copyOfFixture = async (): Promise<string> => {
  const base = await mkdtemp(join(testTempRoot(), 'hyper-migrate-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  cpSync(fixture, join(base, 'data'), { recursive: true })
  return join(base, 'data')
}

const version = (path: string): number => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Number(db.prepare('PRAGMA user_version').get()?.['user_version'])
  } finally {
    db.close()
  }
}

/** What a migration step may never change, as one comparable string. */
const protectedState = (path: string): string => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = (sql: string) => JSON.stringify(db.prepare(sql).all())
    return [
      rows(
        'SELECT position, binding, source, seq FROM history ORDER BY position'
      ),
      rows('SELECT position FROM history_raw ORDER BY position'),
      rows(
        'SELECT id, hex(value) AS v, hex(archived_resume) AS r FROM bindings ORDER BY rowid'
      ),
      rows(
        'SELECT incarnation, hex(value) AS v, hex(resume) AS r, resume_status, active_turn_id FROM state'
      ),
      rows('SELECT * FROM promotion'),
      rows('SELECT id, hex(value) AS v FROM replacements ORDER BY id'),
      rows('SELECT * FROM append_operations ORDER BY binding, id'),
      rows(
        'SELECT * FROM history_lookup ORDER BY kind, id, binding, position, offset'
      )
    ].join('\n')
  } finally {
    db.close()
  }
}

test('a store saved by the previous release is brought up to date at open, without touching what Keepers rely on', async () => {
  const dataDirectory = await copyOfFixture()
  const stores = storePaths(dataDirectory)
  expect(stores).toHaveLength(2)
  expect(storesToMigrate(dataDirectory)).toEqual(stores)
  const before = stores.map(protectedState)
  const sizes = stores.map(path => statSync(path).size)
  const progress: StoreMigrationProgress[] = []
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: testSocketRoot(dirname(dataDirectory)),
    keeperBinary: 'unused',
    providers: [],
    onStoreMigration: step => progress.push(step)
  })
  try {
    expect(progress).toEqual(
      [...sizes].reverse().flatMap(totalBytes => [
        { done: 0, total: 1, doneBytes: 0, totalBytes },
        { done: 1, total: 1, doneBytes: totalBytes, totalBytes }
      ])
    )
    expect(stores.map(version)).toEqual([
      sessionStoreVersion,
      sessionStoreVersion
    ])
    expect(stores.map(protectedState)).toEqual(before)
    expect(storesToMigrate(dataDirectory)).toEqual([])

    const session = { sessionId: 'fixture-session' }
    const users: Extract<SharedEntry, { type: 'message.user' }>[] = []
    await manager.read(session, entry => {
      if (entry.type === 'message.user') users.push(entry)
    })
    expect(users).toContainEqual(
      expect.objectContaining({
        text: 'Context from the consumer.\n\nReply only with OK.',
        metadata: {
          from: { kind: 'system' },
          preface: 'Context from the consumer.'
        }
      })
    )
    expect(users).toContainEqual(
      expect.objectContaining({
        text: 'from an agent',
        metadata: { from: { kind: 'agent', id: 'agent-1', name: 'Helper' } }
      })
    )
    const actNow = users.find(entry => entry.text === 'act now')
    expect(actNow?.metadata).toBeUndefined()

    // Notices sent again under the same ids, as a consumer may at start: the
    // delivered one and the one waiting behind the Stop.
    for (const [commandId, text] of [
      ['news-plain', '<event kind="agent-idle">idle</event>'],
      ['news-held', '<event kind="agent-idle">held</event>']
    ] as const)
      await expect(
        manager.send({
          ...session,
          commandId,
          text,
          metadata: { from: { kind: 'system' } }
        })
      ).resolves.toBeDefined()
  } finally {
    await manager.close()
  }
})

test('step 5 leaves a saved prompt batch as it is, next to an old prompt it brings up to date', async () => {
  const dataDirectory = await copyOfFixture()
  const [store] = storePaths(dataDirectory)
  // A batch is only ever saved in the new message shape; an old prompt beside it still has its preface.
  const batch = serialize({
    command: {
      type: 'prompt-batch',
      messages: [
        { text: 'first', metadata: { from: { kind: 'system' } } },
        {
          text: 'Context.\n\nsecond',
          metadata: { from: { kind: 'system' }, preface: 'Context.' }
        }
      ]
    },
    writes: []
  })
  const old = serialize({
    command: { type: 'prompt', text: 'old body', preface: 'Old context.' },
    from: { kind: 'system' },
    writes: []
  })
  const db = new DatabaseSync(store!)
  db.prepare('INSERT INTO commands (key, value, is_open) VALUES (?, ?, 0)').run(
    'batch-1',
    batch
  )
  db.prepare('INSERT INTO commands (key, value, is_open) VALUES (?, ?, 0)').run(
    'old-1',
    old
  )
  db.close()
  DurableSessionStore.open(dirname(store!), { migrate: true }).close()
  const read = new DatabaseSync(store!, { readOnly: true })
  try {
    const value = (key: string) =>
      read.prepare('SELECT value FROM commands WHERE key = ?').get(key)?.[
        'value'
      ] as Uint8Array
    expect(Buffer.from(value('batch-1'))).toEqual(Buffer.from(batch))
    expect(deserialize(value('old-1'))).toMatchObject({
      command: {
        type: 'prompt',
        text: 'Old context.\n\nold body',
        metadata: { from: { kind: 'system' }, preface: 'Old context.' }
      },
      queued: true
    })
    expect(deserialize(value('old-1')).command).not.toHaveProperty('preface')
  } finally {
    read.close()
  }
})

test('newer, too old, and unreadable stores fail only their own sessions', async () => {
  const dataDirectory = await copyOfFixture()
  const sessions = join(dataDirectory, 'sessions')
  const newer = sessionStoreVersion + 1
  const cases = [
    ['too-old', 'root', 2, 'version 2'],
    ['newer-root', 'root', newer, `version ${newer}`],
    ['newer-active', 'active', newer, `version ${newer}`],
    ['unreadable-root', 'root', null, 'not a database'],
    ['unreadable-active', 'active', null, 'not a database']
  ] as const
  for (const [id, location, number] of cases) {
    cpSync(join(sessions, 'fixture-session'), join(sessions, id), {
      recursive: true
    })
    const path = storePaths(dataDirectory).find(
      path =>
        relative(sessions, path).split(sep)[0] === id &&
        path.split(sep).includes('incarnations') === (location === 'active')
    )!
    if (number === null) writeFileSync(path, 'not a database')
    else {
      const db = new DatabaseSync(path)
      db.exec(`PRAGMA user_version = ${number}`)
      db.close()
    }
  }
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: testSocketRoot(dirname(dataDirectory)),
    keeperBinary: 'unused',
    providers: []
  })
  try {
    expect(version(join(sessions, 'too-old', 'session.sqlite'))).toBe(2)
    const views = await manager.listSessions()
    expect(views).toHaveLength(1 + cases.length)
    for (const [sessionId, , , message] of cases) {
      const view = await manager.getSession({ sessionId })
      expect(view).toEqual({
        sessionId,
        state: 'failed',
        failure: {
          code: 'store-migration-failed',
          message: expect.stringContaining(message),
          options: []
        }
      })
      expect(views).toContainEqual(view)
    }
    await expect(
      manager.restartAgent({ sessionId: 'too-old' })
    ).rejects.toThrow("The session's agent is not waiting for a restart.")
    expect(
      (await manager.getSession({ sessionId: 'fixture-session' })).failure
    ).toBeNull()
  } finally {
    await manager.close()
  }
})

test.each([
  'step',
  'validation'
] as const)('a failure during migration %s rolls back the store version and rewrites', async stage => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const path = join(directory, 'session.sqlite')
  const db = new DatabaseSync(path)
  const history = () =>
    db
      .prepare(
        'SELECT position, hex(value) AS value FROM history ORDER BY position'
      )
      .all()
  try {
    if (stage === 'step')
      db.exec(`
          CREATE TRIGGER fail_second_command BEFORE UPDATE OF value ON commands
          WHEN OLD.key = 'news-preface'
          BEGIN SELECT RAISE(ABORT, 'step failed'); END;
        `)
    else db.exec('DELETE FROM bindings')
    const before = history()
    expect(() =>
      DurableSessionStore.open(directory, { migrate: true })
    ).toThrow(
      stage === 'step' ? 'step failed' : 'Missing Keeper session definition'
    )
    expect(version(path)).toBe(3)
    expect(history()).toEqual(before)
  } finally {
    db.close()
  }
})

test.each([
  { version: 3, format: 'V8', encode: serialize },
  { version: 4, format: 'portable', encode: encodeSavedValue }
])('migrates a deferred prompt in a v$version $format row', async sample => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const db = new DatabaseSync(join(directory, 'session.sqlite'))
  const from = { kind: 'agent', id: 'another-agent', name: 'Agent' }
  const preface = 'context'
  const metadata = { opaque: { type: 'message.user', preface: 'unchanged' } }
  const id = 'deferred-prompt'
  const row = {
    input: {
      id,
      messageId: 'deferred-message',
      owningTurnId: null,
      from,
      command: { type: 'prompt', text: 'body', preface, metadata }
    },
    epoch: 3,
    delivery: { delivery: 'written' as const },
    dispatchedAt: 17
  }
  try {
    db.exec(`PRAGMA user_version = ${sample.version}`)
    db.prepare(
      'INSERT INTO deferred_commands (id, value, finished) VALUES (?, ?, 1)'
    ).run(id, sample.encode(row))
    const store = DurableSessionStore.open(directory, { migrate: true })
    try {
      const input = {
        id,
        messageId: row.input.messageId,
        owningTurnId: null,
        queued: true as const,
        command: {
          type: 'prompt' as const,
          text: 'context\n\nbody',
          metadata: { ...metadata, from, preface }
        }
      }
      expect(store.deferredResult(input)).toEqual(row.delivery)
      const saved = db
        .prepare('SELECT id, value, finished FROM deferred_commands')
        .get()
      const value = saved?.['value'] as Uint8Array
      expect(saved).toMatchObject({ id, finished: 1 })
      if (sample.format === 'V8')
        expect(deserialize(value)).toEqual({ ...row, input })
      else expect(Buffer.from(value.subarray(0, 4)).toString()).toBe('HYPJ')
      expect(decodeSavedValue(value)).toEqual({ ...row, input })
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({
        user_version: sessionStoreVersion
      })
    } finally {
      store.close()
    }
  } finally {
    db.close()
  }
})

// The stand-in agent: a prompt starts a turn; "hold" keeps it open until the
// file "go" appears in its folder.
const agent = `
  const fs = require('node:fs');
  const say = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
  let named = false;
  let held;
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, text, interrupt } = JSON.parse(line);
    if (interrupt) {
      if (held !== undefined) {
        clearInterval(held.wait);
        say({ type: 'end', turn: held.id, settled: true });
        held = undefined;
      }
      return;
    }
    if (!named) { named = true; say({ type: 'vendor-session', handle: 'conversation' }); }
    if (text === 'native-resume') return say({ type: 'resume-status', status: 'confirmed' });
    say({ type: 'start', turn: id, commandId: id });
    say({ type: 'event', item: id + '-reply', text: 'reply to ' + text });
    const hasSchedule = text === 'hold-schedule';
    if (hasSchedule) say({
      type: 'event',
      item: 'schedule-started',
      event: {
        type: 'work.changed',
        work: { kind: 'schedule', workId: 'schedule-1',
          state: 'pending', when: { kind: 'cron', expression: '*/5 * * * *' }, raw: {} }
      }
    });
    if (text !== 'hold' && !hasSchedule) return say({ type: 'end', turn: id, settled: true });
    const wait = setInterval(() => {
      if (!fs.existsSync('go')) return;
      clearInterval(wait);
      held = undefined;
      say({ type: 'event', item: id + '-late', text: 'said while no host was attached' });
      if (hasSchedule) say({ type: 'event', item: 'schedule-ended',
        event: { type: 'work.ended', workId: 'schedule-1', state: 'done', raw: {} } });
      say({ type: 'end', turn: id, settled: true });
    }, 10);
    held = { id, wait };
  });
`
const standIn = (folder: string) => {
  const bundle = fakeProvider()
  bundle.agent.launchSpec = () => ({
    command: process.execPath,
    args: ['-e', agent],
    cwd: folder,
    channels: [{ id: stdioChannel, type: 'stdio' }],
    env: testAgentEnvironment()
  })
  bundle.agent.driver.encode = (_state, command, id) =>
    command.type === 'prompt'
      ? [
          {
            connection: stdio,
            bytes: Buffer.from(
              `${JSON.stringify({ id, text: command.text })}\n`
            )
          }
        ]
      : command.type === 'interrupt'
        ? [{ connection: stdio, bytes: Buffer.from('{"interrupt":true}\n') }]
        : []
  // A resumed agent is asked to confirm its conversation, as a harness does.
  const initial = bundle.agent.fold.initial
  bundle.agent.fold.initial = input => {
    const first = initial(input)
    return input.mode !== 'resume'
      ? first
      : {
          ...first,
          out: [
            ...first.out,
            {
              type: 'send' as const,
              actionId: 'native-resume',
              connection: stdio,
              bytes: Buffer.from(
                `${JSON.stringify({ text: 'native-resume' })}\n`
              )
            }
          ]
        }
  }
  return publicReplayDisplay(bundle, false)
}

/** The previous release's shape of the summary: no Stop counters, version 3. */
const backToVersion3 = (path: string): void => {
  const db = new DatabaseSync(path)
  try {
    const head = db
      .prepare('SELECT rowid AS k, value AS v FROM history_head')
      .get()
    const summary = deserialize(head?.['v'] as Uint8Array)
    const queue = summary?.observedQueue?.queue
    if (queue !== undefined) {
      delete queue.intentStops
      delete queue.stopCount
      delete queue.releaseCount
      db.prepare('UPDATE history_head SET value = ? WHERE rowid = ?').run(
        serialize(summary),
        head?.['k'] as number
      )
    }
    db.exec('PRAGMA user_version = 3')
  } finally {
    db.close()
  }
}

test.skipIf(keeperBinary === null)(
  'an agent mid-turn across the update: its store migrates before the attach, and the turn completes once from the replay',
  async () => {
    const base = await mkdtemp(join(testTempRoot(), 'hyper-migrate-live-'))
    const dataDirectory = join(base, 'data')
    const options = {
      dataDirectory,
      socketRoot: testSocketRoot(base),
      keeperBinary: keeperBinary!,
      providers: [standIn(base)]
    }
    const first = await createTestSessionManager(options)
    let second: Awaited<ReturnType<typeof createTestSessionManager>> | undefined
    try {
      const session = await first.startSession({
        sessionId: 'mid-turn',
        provider: options.providers[0]!.id,
        model: 'fake-model',
        folder: base,
        commandId: 'hold-turn',
        text: 'hold'
      })
      await vi.waitFor(async () =>
        expect((await first.getSession(session)).state).toBe('working')
      )
      await first.detach()
      const [store] = storePaths(dataDirectory)
      backToVersion3(store!)
      const before = protectedState(store!)
      // The agent ends its turn while no host is attached; its Keeper keeps it.
      writeFileSync(join(base, 'go'), '')
      let atMigration: string | undefined
      second = await createTestSessionManager({
        ...options,
        onStoreMigration: ({ done, total }) => {
          if (done === total) atMigration = protectedState(store!)
        }
      })
      expect(atMigration).toBe(before)
      expect(version(store!)).toBe(sessionStoreVersion)
      const reopened = second
      await vi.waitFor(async () => {
        const ends: string[] = []
        const said: string[] = []
        await reopened.read(session, entry => {
          if (entry.type === 'turn.completed') ends.push(entry.turnId ?? '')
          if (entry.type === 'text.completed') said.push(entry.text)
        })
        expect(said).toContain('said while no host was attached')
        expect(ends.filter(id => id === 'hold-turn')).toHaveLength(1)
      })
      expect((await reopened.getSession(session)).failure).toBeNull()
    } finally {
      await (second ?? first).stopEverything().catch(() => undefined)
      await second?.close().catch(() => undefined)
      await first.close().catch(() => undefined)
      await rm(base, { recursive: true, force: true })
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  'a held legacy preface is delivered after release with its full text and sender',
  async () => {
    const base = await mkdtemp(join(testTempRoot(), 'hyper-migrate-held-'))
    const dataDirectory = join(base, 'data')
    const options = {
      dataDirectory,
      socketRoot: testSocketRoot(base),
      keeperBinary: keeperBinary!,
      providers: [standIn(base)]
    }
    const first = await createTestSessionManager(options)
    let second: Awaited<ReturnType<typeof createTestSessionManager>> | undefined
    try {
      const session = await first.startSession({
        sessionId: 'held',
        provider: options.providers[0]!.id,
        model: 'fake-model',
        folder: base,
        commandId: 'opening',
        text: 'hold'
      })
      await vi.waitFor(async () =>
        expect((await first.getSession(session)).state).toBe('working')
      )
      await expect(
        first.send({
          ...session,
          commandId: 'held-message',
          text: 'body',
          queue: true
        })
      ).resolves.toBe('queued')
      await first.detach()
      const [path] = storePaths(dataDirectory)
      const db = new DatabaseSync(path!)
      const savedQueue = () =>
        deserialize(
          db.prepare('SELECT value FROM history_head').get()?.[
            'value'
          ] as Uint8Array
        )
      const metadata = {
        opaque: { type: 'message.user', text: 'nested', preface: 'keep' }
      }
      const summary = savedQueue()
      const queue = summary.observedQueue.queue
      const sender = { kind: 'agent', id: 'another-agent', name: 'Agent' }
      expect(queue.queued).toHaveLength(1)
      queue.stopped = true
      queue.stopCount = 3
      queue.releaseCount = 2
      queue.intentStops = { 'held-message': 1 }
      queue.personSends = ['prior-send']
      Object.assign(queue.queued[0], {
        from: sender,
        preface: 'context',
        metadata
      })
      db.prepare('UPDATE history_head SET value = ?').run(serialize(summary))
      db.exec('PRAGMA user_version = 4')
      const { from, preface, ...message } = queue.queued[0]
      const { queued, ...expectedQueue } = queue
      const expectedMetadata = { ...metadata, from, preface }
      let migrated: unknown
      try {
        second = await createTestSessionManager({
          ...options,
          onStoreMigration: ({ done }) => {
            if (done === 1) migrated = savedQueue().observedQueue.queue
          }
        })
      } finally {
        db.close()
      }
      expect(migrated).toEqual({
        ...expectedQueue,
        queued: [
          { ...message, text: 'context\n\nbody', metadata: expectedMetadata }
        ]
      })
      writeFileSync(join(base, 'go'), '')
      const reopened = second
      await vi.waitFor(async () =>
        expect((await reopened.getSession(session)).state).toBe('idle')
      )
      await expect(
        reopened.releaseQueue({
          ...session,
          commandId: 'release'
        })
      ).resolves.toBe('released')
      await vi.waitFor(async () => {
        const events: SharedEntry[] = []
        await reopened.read(session, entry => {
          events.push(entry)
        })
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'text.completed',
            text: 'reply to context\n\nbody'
          })
        )
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'message.user',
            messageId: 'held-message',
            text: 'context\n\nbody',
            metadata: expectedMetadata
          })
        )
      })
    } finally {
      await (second ?? first).stopEverything().catch(() => undefined)
      await second?.close().catch(() => undefined)
      await first.close().catch(() => undefined)
      await rm(base, { recursive: true, force: true })
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  'close stops the Keeper of a session with an unreadable store',
  async () => {
    const base = await mkdtemp(join(testTempRoot(), 'hyper-migrate-stop-'))
    const dataDirectory = join(base, 'data')
    const options = {
      dataDirectory,
      socketRoot: testSocketRoot(base),
      keeperBinary: keeperBinary!,
      providers: [standIn(base)]
    }
    const first = await createTestSessionManager(options)
    let second: Awaited<ReturnType<typeof createTestSessionManager>> | undefined
    try {
      const session = await first.startSession({
        provider: options.providers[0]!.id,
        model: 'fake-model',
        folder: base,
        text: 'hold'
      })
      await first.detach()
      const [path] = storePaths(dataDirectory)
      const descriptor = JSON.parse(
        readFileSync(join(dirname(path!), 'keeper.json'), 'utf8')
      )
      process.kill(descriptor.keeper.pid, 0)
      writeFileSync(path!, 'not a database')
      second = await createTestSessionManager(options)
      expect((await second.getSession(session)).failure?.code).toBe(
        'store-migration-failed'
      )
      await second.close()
      expect(() => process.kill(descriptor.keeper.pid, 0)).toThrow(/ESRCH/)
      expect(readFileSync(path!, 'utf8')).toBe('not a database')
    } finally {
      await (second ?? first).close().catch(() => undefined)
      await rm(base, { recursive: true, force: true })
    }
  }
)

test.skipIf(keeperBinary === null)(
  'an agent on another Keeper protocol is shown as failed, and restartAgent resumes it on a fresh harness',
  async () => {
    const base = await mkdtemp(join(testTempRoot(), 'hyper-restart-agent-'))
    const dataDirectory = join(base, 'data')
    const options = {
      dataDirectory,
      socketRoot: testSocketRoot(base),
      keeperBinary: keeperBinary!,
      providers: [standIn(base)]
    }
    const first = await createTestSessionManager(options)
    const session = { sessionId: 'old-keeper' }
    await first.startSession({
      ...session,
      provider: options.providers[0]!.id,
      model: 'fake-model',
      folder: base,
      commandId: 'opening',
      text: 'hello'
    })
    await vi.waitFor(async () =>
      expect((await first.getSession(session)).state).toBe('idle')
    )
    await vi.waitFor(async () =>
      expect((await first.getSession(session)).vendorSessionId).toBe(
        'conversation'
      )
    )
    await first.detach()
    // Its Keeper now answers with another protocol, as one from an older release would.
    const connect = keeperClient.connectKeeper
    const spy = vi
      .spyOn(keeperClient, 'connectKeeper')
      .mockImplementation(async (...args) => {
        const client = await connect(...args)
        if (client === null) return client
        const identify = client.identify.bind(client)
        return Object.assign(client, {
          identify: async () => {
            const identity = await identify()
            return {
              ...identity,
              protocolVersion: identity.protocolVersion + 1
            }
          }
        })
      })
    let second: Awaited<ReturnType<typeof createTestSessionManager>> | undefined
    try {
      second = await createTestSessionManager(options)
      expect((await second.getSession(session)).failure).toMatchObject({
        code: 'incompatible-keeper',
        options: ['restart-agent']
      })
      spy.mockRestore()
      const [path] = storePaths(dataDirectory)
      const db = new DatabaseSync(path!)
      const resume = db.prepare('SELECT resume FROM state').get()?.[
        'resume'
      ] as Uint8Array
      const descriptor = join(dirname(path!), 'keeper.json')
      const before = readFileSync(descriptor, 'utf8')
      try {
        db.exec('UPDATE state SET resume = NULL')
        await expect(second.restartAgent(session)).rejects.toThrow(
          /saved conversation/i
        )
        expect(readFileSync(descriptor, 'utf8')).toBe(before)
        db.prepare('UPDATE state SET resume = ?').run(resume)
      } finally {
        db.close()
      }
      const launch = vi.spyOn(options.providers[0]!.agent, 'launchSpec')
      const results = await Promise.all([
        second.restartAgent(session),
        second.restartAgent(session)
      ])
      expect(results).toEqual([{ restarted: true }, { restarted: true }])
      expect(launch).toHaveBeenCalledTimes(1)
      expect((await second.getSession(session)).failure).toBeNull()
      await second.send({ ...session, text: 'after restart', queue: false })
      const reopened = second
      await vi.waitFor(async () => {
        const said: string[] = []
        await reopened.read(session, entry => {
          if (entry.type === 'text.completed') said.push(entry.text)
        })
        expect(said).toContain('reply to after restart')
      })
      await expect(second.restartAgent(session)).resolves.toEqual({
        restarted: true
      })
      expect(launch).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
      await (second ?? first).stopEverything().catch(() => undefined)
      await second?.close().catch(() => undefined)
      await first.close().catch(() => undefined)
      if (existsSync(base)) await rm(base, { recursive: true, force: true })
    }
  },
  60_000
)

const liveTurnId = 'abf37e84-7190-57ca-8fe1-d2d9e6809460'

/** A saved value that is a record, as these rows always are. */
const savedRecord = (bytes: Uint8Array): Record<string, unknown> => {
  const value = decodeSavedValue(bytes)
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a saved record.')
  return { ...value }
}

/** Makes the store's binding an Antigravity one; returns its id. */
const asAntigravity = (db: DatabaseSync): string => {
  const binding = db.prepare('SELECT id, value FROM bindings').get()
  const id = binding?.['id'] as string
  const value = binding?.['value'] as Uint8Array
  db.prepare('UPDATE bindings SET value = ? WHERE id = ?').run(
    encodeLike(value, {
      ...savedRecord(value),
      providerId: 'antigravity'
    }),
    id
  )
  return id
}

/** A history row whose display holds `events`, in the keeper's key shape. */
const historyRow = (
  db: DatabaseSync,
  bindingId: string,
  position: number,
  events: readonly (Record<string, unknown> & { type: string })[],
  indexDisplay = false
) => {
  const key = (kind: string, id: unknown) =>
    JSON.stringify([bindingId, 'stdio#0', 'in', position, 0, kind, id, null])
  db.prepare(
    "INSERT INTO history (position, binding, source, seq, value) VALUES (?, ?, 'keeper', ?, ?)"
  ).run(
    position,
    bindingId,
    position,
    serialize({
      type: 'batch',
      batch: {
        savedSeq: position,
        activeTurnId: liveTurnId,
        display: events.map(event => ({
          type: 'event',
          key: key(event.type, event['toolCallId'] ?? event['turnId'] ?? null),
          event: { at: 1798013859388, ...event }
        })),
        ends: [],
        raw: []
      }
    })
  )
  if (indexDisplay) {
    const lookup = db.prepare(
      "INSERT INTO history_lookup VALUES ('display-key', ?, ?, ?, ?, NULL)"
    )
    for (const [offset, event] of events.entries())
      lookup.run(
        key(event.type, event['toolCallId'] ?? event['turnId'] ?? null),
        bindingId,
        position,
        offset
      )
  }
}

/** A tool.started row and its raw frame, shaped like a live Antigravity tool_call. */
const antigravityCall = (
  db: DatabaseSync,
  bindingId: string,
  position: number,
  callId: string,
  status: string
) => {
  historyRow(db, bindingId, position, [
    {
      type: 'tool.started',
      turnId: liveTurnId,
      toolCallId: callId,
      name: 'update_steps',
      kind: 'other',
      input: '{}'
    }
  ])
  const update = {
    sessionUpdate: 'tool_call',
    toolCallId: callId,
    name: 'update_steps',
    args: { steps: [{ status: 'done', title: 'Rebase' }] },
    status,
    kind: 'other',
    title: 'Run update_steps',
    rawInput: { steps: [{ status: 'done', title: 'Rebase' }] }
  }
  db.prepare('INSERT INTO history_raw (position, value) VALUES (?, ?)').run(
    position,
    serialize([
      {
        type: 'raw',
        key: JSON.stringify([
          bindingId,
          'stdio#0',
          'in',
          position,
          0,
          'raw',
          null,
          null
        ]),
        frame: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'v1', update }
        }
      }
    ])
  )
}

/** Sets the saved summary's open tools. */
const openTools = (db: DatabaseSync, ids: readonly string[]) => {
  const head = db.prepare('SELECT value FROM history_head').get()
  const value = head?.['value'] as Uint8Array
  db.prepare('UPDATE history_head SET value = ?').run(
    encodeLike(value, { ...savedRecord(value), openTools: new Set(ids) })
  )
}

test('step 6 completes an Antigravity call agy started already finished, once, and leaves a running call open', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  const db = new DatabaseSync(file)
  const bindingId = asAntigravity(db)
  try {
    antigravityCall(db, bindingId, 1001, 'finished-call', 'completed')
    antigravityCall(db, bindingId, 1002, 'running-call', 'in_progress')
    openTools(db, ['finished-call', 'running-call'])
  } finally {
    db.close()
  }
  const turnId = liveTurnId
  const store = DurableSessionStore.open(directory, { migrate: true })
  try {
    expect(store.historySummary().openTools).toEqual(new Set(['running-call']))
  } finally {
    store.close()
  }
  const read = new DatabaseSync(file)
  try {
    expect(version(file)).toBe(sessionStoreVersion)
    const row = decodeSavedValue(
      read.prepare('SELECT value FROM history WHERE position = 1001').get()?.[
        'value'
      ] as Uint8Array
    )
    expect(row).toMatchObject({
      batch: {
        display: [
          { event: { type: 'tool.started', toolCallId: 'finished-call' } },
          {
            key: JSON.stringify([
              bindingId,
              'stdio#0',
              'in',
              1001,
              0,
              'tool.completed',
              'finished-call',
              null
            ]),
            event: {
              type: 'tool.completed',
              turnId,
              toolCallId: 'finished-call',
              status: 'completed',
              at: 1798013859388
            }
          }
        ]
      }
    })
    // A second run finds nothing left to do.
    const saved = () =>
      JSON.stringify(
        read
          .prepare(
            'SELECT hex(value) AS v FROM history UNION ALL SELECT hex(value) FROM history_head'
          )
          .all()
      )
    const before = saved()
    antigravityFinishedCalls.run(read, { otherStores: [] })
    expect(saved()).toBe(before)
  } finally {
    read.close()
  }
})

test('step 6 drops a turn index built before it, so a ranged read sees the completed call', async () => {
  const dataDirectory = await copyOfFixture()
  // The active incarnation's store, which readers read.
  const file = storePaths(dataDirectory).find(path =>
    path.split(sep).includes('incarnations')
  )
  if (file === undefined) throw new Error('missing active store')
  const directory = dirname(file)
  // The turn index lives in the session's root store.
  const root = join(dataDirectory, 'sessions', 'fixture-session')
  const manager = () =>
    createTestSessionManager({
      dataDirectory,
      socketRoot: testSocketRoot(dirname(dataDirectory)),
      keeperBinary: 'unused',
      providers: []
    })
  const sessionId = 'fixture-session'
  const ourTurn = async () => {
    const opened = await manager()
    try {
      const { turns } = await opened.readConversation({ sessionId })
      const id = turns.at(-1)?.id
      if (id === undefined) throw new Error('missing turn')
      const parts = []
      for await (const part of opened.readTurns({
        sessionId,
        fromTurn: id,
        toTurn: id
      }))
        parts.push(part)
      return parts.flatMap(part => (part.kind === 'turn' ? part.tools : []))
    } finally {
      await opened.close()
    }
  }
  // Brought to the current version first, then given a call as the old fold saved it.
  ;(await manager()).close()
  const db = new DatabaseSync(file)
  try {
    const bindingId = asAntigravity(db)
    historyRow(db, bindingId, 1000, [
      { type: 'turn.started', turnId: liveTurnId }
    ])
    antigravityCall(db, bindingId, 1001, 'finished-call', 'completed')
    historyRow(db, bindingId, 1002, [
      { type: 'turn.completed', turnId: liveTurnId, outcome: 'completed' }
    ])
    // Rows added here, not by a store: the caches built at the first open rebuild.
    for (const cache of ['reader_cache_v2', 'recent_messages', 'turn_index_v1'])
      db.exec(`DROP TABLE IF EXISTS ${cache}`)
  } finally {
    db.close()
  }
  // The index this read builds shows the call as the old fold left it.
  expect(await ourTurn()).toEqual([
    expect.objectContaining({ name: 'update_steps', status: 'running' })
  ])
  const indexRows = () => {
    const read = new DatabaseSync(join(root, 'session.sqlite'), {
      readOnly: true
    })
    try {
      return Number(
        read.prepare('SELECT count(*) AS n FROM turn_index_v1').get()?.['n']
      )
    } finally {
      read.close()
    }
  }
  expect(indexRows()).toBeGreaterThan(0)
  for (const store of [file, join(root, 'session.sqlite')]) {
    const rewind = new DatabaseSync(store)
    // Open in the summary as the old fold left it; the summary is saved, not derived.
    if (store === file) openTools(rewind, ['finished-call'])
    rewind.exec('PRAGMA user_version = 5')
    rewind.close()
    DurableSessionStore.open(dirname(store), { migrate: true }).close()
  }
  expect(indexRows()).toBe(0)
  expect(await ourTurn()).toEqual([
    expect.objectContaining({ name: 'update_steps', status: 'completed' })
  ])
})

test('step 7 turns a saved question into one ask and gives its answer per-question answers', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  const db = new DatabaseSync(file)
  try {
    const bindingId = db.prepare('SELECT id FROM bindings').get()?.[
      'id'
    ] as string
    historyRow(db, bindingId, 1001, [
      {
        type: 'question',
        turnId: liveTurnId,
        questionId: 'old-question',
        text: 'Which color?',
        options: ['Red', 'Blue']
      },
      {
        type: 'question.answered',
        turnId: liveTurnId,
        questionId: 'old-question',
        text: 'Blue'
      }
    ])
    // The lookup row a store writes with every question.
    db.prepare(
      "INSERT INTO history_lookup (kind, id, binding, position, offset) VALUES ('question', 'old-question', ?, 1001, 0)"
    ).run(bindingId)
  } finally {
    db.close()
  }
  DurableSessionStore.open(directory, { migrate: true }).close()
  const read = new DatabaseSync(file)
  try {
    expect(version(file)).toBe(sessionStoreVersion)
    const row = decodeSavedValue(
      read.prepare('SELECT value FROM history WHERE position = 1001').get()?.[
        'value'
      ] as Uint8Array
    )
    const events = (
      row as { batch: { display: { event: Record<string, unknown> }[] } }
    ).batch.display.map(item => item.event)
    expect(events).toEqual([
      {
        at: 1798013859388,
        type: 'question',
        turnId: liveTurnId,
        questionId: 'old-question',
        questions: [
          {
            id: '1',
            text: 'Which color?',
            options: [{ label: 'Red' }, { label: 'Blue' }],
            multiSelect: false,
            allowsText: true
          }
        ],
        request: null
      },
      {
        at: 1798013859388,
        type: 'question.answered',
        turnId: liveTurnId,
        questionId: 'old-question',
        text: 'Blue',
        answers: { '1': { text: 'Blue' } }
      }
    ])
    // A second run finds nothing left to do.
    const saved = () =>
      JSON.stringify(read.prepare('SELECT hex(value) AS v FROM history').all())
    const before = saved()
    questionShape.run(read, { otherStores: [] })
    expect(saved()).toBe(before)
  } finally {
    read.close()
  }
})

test('step 7 keeps the turn index, and drops the reader caches only in every store of a session with questions', async () => {
  const dataDirectory = await copyOfFixture()
  const root = join(dataDirectory, 'sessions', 'fixture-session')
  const incarnation = storePaths(dataDirectory).find(path =>
    path.split(sep).includes('incarnations')
  )
  if (incarnation === undefined) throw new Error('missing incarnation store')
  const stores = [join(root, 'session.sqlite'), incarnation]
  for (const store of stores)
    DurableSessionStore.open(dirname(store), { migrate: true }).close()
  const caches = ['recent_messages', 'reader_cache_v2', 'turn_index_v1']
  /** Gives every store a row in each cache and sets it back to version 6. */
  const asVersion6 = () => {
    for (const store of stores) {
      const db = new DatabaseSync(store)
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS recent_messages (version INTEGER NOT NULL, kind INTEGER NOT NULL, number INTEGER NOT NULL, id TEXT, position INTEGER, state BLOB, PRIMARY KEY(version, kind, number));
          CREATE TABLE IF NOT EXISTS reader_cache_v2 (id INTEGER PRIMARY KEY, position INTEGER NOT NULL, value BLOB NOT NULL);
          CREATE TABLE IF NOT EXISTS turn_index_v1 (id INTEGER PRIMARY KEY, position INTEGER NOT NULL, value BLOB NOT NULL);
          INSERT OR REPLACE INTO recent_messages VALUES (1, 1, 1, NULL, 0, NULL);
          INSERT OR REPLACE INTO reader_cache_v2 VALUES (1, 0, x'00');
          INSERT OR REPLACE INTO turn_index_v1 VALUES (0, 0, x'00');
          PRAGMA user_version = 6;
        `)
      } finally {
        db.close()
      }
    }
  }
  const cacheRows = () =>
    stores.map(store => {
      const db = new DatabaseSync(store, { readOnly: true })
      try {
        return Object.fromEntries(
          caches.map(cache => [
            cache,
            Number(
              db.prepare(`SELECT count(*) AS n FROM ${cache}`).get()?.['n']
            )
          ])
        )
      } finally {
        db.close()
      }
    })
  // The root store first: its decision must see the incarnation's question.
  const migrate = () => {
    for (const store of stores)
      DurableSessionStore.open(dirname(store), { migrate: true }).close()
  }
  const kept = { recent_messages: 1, reader_cache_v2: 1, turn_index_v1: 1 }
  const dropped = { recent_messages: 0, reader_cache_v2: 0, turn_index_v1: 1 }

  asVersion6()
  migrate()
  expect(cacheRows()).toEqual([kept, kept])

  // A question saved in the incarnation, with its lookup row as a store writes it.
  const db = new DatabaseSync(incarnation)
  try {
    const bindingId = db.prepare('SELECT incarnation FROM state').get()?.[
      'incarnation'
    ] as string
    historyRow(db, bindingId, 1001, [
      {
        type: 'question',
        turnId: liveTurnId,
        questionId: 'old-question',
        text: 'Which color?'
      }
    ])
    db.prepare(
      "INSERT INTO history_lookup (kind, id, binding, position, offset) VALUES ('question', 'old-question', ?, 1001, 0)"
    ).run(bindingId)
  } finally {
    db.close()
  }
  asVersion6()
  migrate()
  expect(cacheRows()).toEqual([dropped, dropped])
  expect(stores.map(version)).toEqual([
    sessionStoreVersion,
    sessionStoreVersion
  ])
})

test('step 7 does not read the stores of a session without questions, and keeps their caches', async () => {
  const dataDirectory = await copyOfFixture()
  const root = join(dataDirectory, 'sessions', 'fixture-session')
  const incarnation = storePaths(dataDirectory).find(path =>
    path.split(sep).includes('incarnations')
  )
  if (incarnation === undefined) throw new Error('missing incarnation store')
  const stores = [join(root, 'session.sqlite'), incarnation]
  for (const store of stores)
    DurableSessionStore.open(dirname(store), { migrate: true }).close()
  // A row that holds the bytes "question" but cannot be decoded: reading it
  // would fail the migration.
  const unreadable = Buffer.from('HYPJ\x01\x00{"type":"question"', 'latin1')
  const rewind = () => {
    for (const store of stores) {
      const db = new DatabaseSync(store)
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS recent_messages (version INTEGER NOT NULL, kind INTEGER NOT NULL, number INTEGER NOT NULL, id TEXT, position INTEGER, state BLOB, PRIMARY KEY(version, kind, number));
          CREATE TABLE IF NOT EXISTS reader_cache_v2 (id INTEGER PRIMARY KEY, position INTEGER NOT NULL, value BLOB NOT NULL);
          INSERT OR REPLACE INTO recent_messages VALUES (1, 1, 1, NULL, 0, NULL);
          INSERT OR REPLACE INTO reader_cache_v2 VALUES (1, 0, x'00');
          PRAGMA user_version = 6;
        `)
      } finally {
        db.close()
      }
    }
  }
  const rootStore = new DatabaseSync(stores[0] as string)
  try {
    const bindingId = rootStore.prepare('SELECT id FROM bindings').get()?.[
      'id'
    ] as string
    rootStore
      .prepare(
        "INSERT INTO history (position, binding, source, seq, value) VALUES (2001, ?, 'local', NULL, ?)"
      )
      .run(bindingId, unreadable)
  } finally {
    rootStore.close()
  }
  rewind()
  for (const store of stores)
    DurableSessionStore.open(dirname(store), { migrate: true }).close()
  for (const store of stores) {
    const db = new DatabaseSync(store, { readOnly: true })
    try {
      expect(version(store)).toBe(sessionStoreVersion)
      for (const cache of ['recent_messages', 'reader_cache_v2'])
        expect(
          Number(db.prepare(`SELECT count(*) AS n FROM ${cache}`).get()?.['n'])
        ).toBe(1)
    } finally {
      db.close()
    }
  }
  const saved = new DatabaseSync(stores[0] as string, { readOnly: true })
  try {
    expect(
      Buffer.from(
        saved
          .prepare('SELECT value FROM history WHERE position = 2001')
          .get()?.['value'] as Uint8Array
      ).equals(unreadable)
    ).toBe(true)
  } finally {
    saved.close()
  }

  // Once the session has a question, the same row is read.
  const other = new DatabaseSync(incarnation)
  try {
    const bindingId = other.prepare('SELECT id FROM bindings').get()?.[
      'id'
    ] as string
    other
      .prepare(
        "INSERT INTO history_lookup (kind, id, binding, position, offset) VALUES ('question', 'a-question', ?, 1, 0)"
      )
      .run(bindingId)
  } finally {
    other.close()
  }
  rewind()
  expect(() =>
    DurableSessionStore.open(dirname(stores[0] as string), { migrate: true })
  ).toThrow(/in JSON/)
})

const migrationFiles = (dataDirectory: string) =>
  createSessionFiles({
    sessionsRoot: join(dataDirectory, 'sessions'),
    ownsFolder: () => true
  })

const prepareHistory = async (dataDirectory: string) => {
  await migrationFiles(dataDirectory).prepareHistory(
    'fixture-session' as SessionId
  )
}

test('store preparation recovers a hot rollback journal before checking the schema', async () => {
  const dataDirectory = await copyOfFixture()
  await prepareHistory(dataDirectory)
  const path = join(
    dataDirectory,
    'sessions',
    'fixture-session',
    'session.sqlite'
  )
  const writer = spawnSync(
    process.execPath,
    [
      '-e',
      `const { DatabaseSync } = require('node:sqlite')
       const db = new DatabaseSync(process.argv[1])
       db.exec(\`
         PRAGMA journal_mode=DELETE;
         CREATE TABLE crash_fixture (value BLOB);
         INSERT INTO crash_fixture VALUES (zeroblob(65536));
         PRAGMA cache_size=1;
         BEGIN IMMEDIATE;
         UPDATE crash_fixture SET value=randomblob(65536);
         PRAGMA user_version=14;
       \`)
       process.kill(process.pid, 'SIGKILL')`,
      path
    ],
    { encoding: 'utf8' }
  )
  expect(writer.error, writer.stderr).toBeUndefined()
  expect(() => version(path)).toThrow(/readonly database/)
  const filesWithoutLease = createSessionFiles({
    sessionsRoot: join(dataDirectory, 'sessions'),
    ownsFolder: () => false
  })
  const id = 'fixture-session' as SessionId
  await expect(filesWithoutLease.prepareStores(id)).rejects.toMatchObject({
    kind: 'cancelled'
  })
  expect(() => version(path)).toThrow(/readonly database/)

  await prepareHistory(dataDirectory)
  expect(version(path)).toBe(sessionStoreVersion)
  await expect(filesWithoutLease.prepareStores(id)).resolves.toContain(
    dirname(path)
  )
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    expect(
      db
        .prepare(
          'SELECT value = zeroblob(65536) AS restored FROM crash_fixture'
        )
        .get()
    ).toEqual({ restored: 1 })
  } finally {
    db.close()
  }
})

test('history preparation discovers repair markers and skips stores it already checked', async () => {
  const dataDirectory = await copyOfFixture()
  const files = migrationFiles(dataDirectory)
  const id = 'fixture-session' as SessionId
  await files.prepareHistory(id)
  const opened = vi.spyOn(DurableSessionStore, 'open')
  try {
    await files.prepareHistory(id)
    expect(opened).not.toHaveBeenCalled()
  } finally {
    opened.mockRestore()
  }
  const archive = storePaths(dataDirectory).find(path =>
    path.split(sep).includes('incarnations')
  )!
  const db = new DatabaseSync(archive)
  try {
    plantStuckTools(db, grokProviderId)
    db.exec('PRAGMA user_version = 10')
  } finally {
    db.close()
  }
  const reopened = migrationFiles(dataDirectory)
  await reopened.prepareHistory(id)
  const store = reopened.openDirectory(dirname(archive))
  try {
    expect(store.pendingHistoryRepairs()).toEqual([])
    expect(version(archive)).toBe(sessionStoreVersion)
  } finally {
    store.close()
  }
})

test.each([
  'valid',
  'broken'
] as const)('concurrent reads and views migrate a %s retired store once after attach', async archiveKind => {
  const dataDirectory = await copyOfFixture()
  await prepareHistory(dataDirectory)
  const files = migrationFiles(dataDirectory)
  const id = 'fixture-session' as SessionId
  const next = 'next-store' as Incarnation
  const current = files.openActive(id)
  let archive: string
  try {
    const from = current.store.definition.incarnation
    archive = join(current.store.directory, 'session.sqlite')
    const definition = { ...current.store.definition, incarnation: next }
    const healthy = 'healthy' as SessionId
    const healthyStore = DurableSessionStore.create(files.root(healthy), {
      ...definition,
      sessionId: healthy
    })
    healthyStore.markStopped()
    healthyStore.close()
    const nextStore = DurableSessionStore.create(
      files.incarnation(id, next),
      definition
    )
    nextStore.markStopped()
    nextStore.close()
    const revision =
      (current.promotion?.historyBase ?? 0) + current.store.historyRevision()
    files.promoteReplacement(
      current.index,
      {
        input: {
          sessionId: id,
          operationId: next,
          expected: { incarnation: from, historyRevision: revision },
          mode: { kind: 'fresh' },
          historyChange: null
        },
        definition,
        result: { from, to: next, status: 'confirmed' },
        step: 'committed'
      },
      revision + 1,
      false
    )
  } finally {
    current.close()
  }
  const db = new DatabaseSync(archive)
  try {
    db.exec('PRAGMA user_version = 14')
    if (archiveKind === 'broken') db.exec('DELETE FROM bindings')
  } finally {
    db.close()
  }
  const state = protectedState(archive)
  const progress: StoreMigrationProgress[] = []
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: testSocketRoot(dirname(dataDirectory)),
    keeperBinary: 'unused',
    providers: [],
    onStoreMigration: item => progress.push(item)
  })
  try {
    expect(version(archive)).toBe(14)
    expect(progress).toEqual([])
    const page = manager.read({ sessionId: id, messages: 1 }, () => {})
    expect(version(archive)).toBe(14)
    expect(progress).toEqual([])
    const reads = Promise.allSettled([
      page,
      manager.read({ sessionId: id, types: ['notice'] }, () => {})
    ])
    const [list, session, results] = await Promise.all([
      manager.listSessions(),
      manager.getSession({ sessionId: id }),
      reads
    ])
    expect(list).toContainEqual(
      expect.objectContaining({ sessionId: id, failure: session.failure })
    )
    expect(list).toContainEqual(
      expect.objectContaining({ sessionId: 'healthy', failure: null })
    )
    if (archiveKind === 'valid') {
      expect(results.map(result => result.status)).toEqual([
        'fulfilled',
        'fulfilled'
      ])
      expect(session.failure).toBeNull()
      expect(version(archive)).toBe(sessionStoreVersion)
    } else {
      for (const result of results)
        expect(result).toMatchObject({
          status: 'rejected',
          reason: {
            kind: 'store-migration-failed',
            message: expect.stringContaining(
              'Missing Keeper session definition'
            )
          }
        })
      expect(session.failure?.code).toBe('store-migration-failed')
      expect(version(archive)).toBe(14)
    }
    expect(protectedState(archive)).toBe(state)
    expect(progress.map(({ done }) => done)).toEqual([0, 1])
  } finally {
    await manager.close()
  }
})

test('opening non-Codex and non-Grok stores from version 8 does no history row work', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  const db = new DatabaseSync(file)
  try {
    migrateStore(db, version(file), 8, () => undefined, storeSession(directory))
    const historyTables = new Set([
      'history',
      'history_lookup',
      'history_raw',
      'history_head'
    ])
    db.setAuthorizer((action, table) =>
      (action === constants.SQLITE_READ ||
        action === constants.SQLITE_UPDATE ||
        action === constants.SQLITE_INSERT ||
        action === constants.SQLITE_DELETE) &&
      table !== null &&
      historyTables.has(table)
        ? constants.SQLITE_DENY
        : constants.SQLITE_OK
    )
    migrateStore(
      db,
      8,
      sessionStoreVersion,
      () => undefined,
      storeSession(directory)
    )
    expect(version(file)).toBe(sessionStoreVersion)
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name = 'pending_history_repair'"
        )
        .get()
    ).toBeUndefined()
  } finally {
    db.close()
  }
})

test("a version 8 store reaches the current version and moves only a Codex call's saved page address", async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  const db = new DatabaseSync(file)
  const card = 'ui://probe/card.html'
  const completed = (toolCallId: string) => ({
    type: 'tool.completed',
    turnId: liveTurnId,
    toolCallId,
    output: 'Card shown',
    status: 'completed',
    resources: [
      { uri: card, display: 'fullscreen' },
      { uri: 'file:///notes.md' }
    ]
  })
  try {
    migrateStore(db, version(file), 8, () => undefined, storeSession(directory))
    const binding = db.prepare('SELECT id, value FROM bindings').get()
    const codexId = binding?.['id'] as string
    const value = binding?.['value'] as Uint8Array
    db.prepare('UPDATE bindings SET value = ? WHERE id = ?').run(
      encodeLike(value, { ...savedRecord(value), providerId: 'codex' }),
      codexId
    )
    db.prepare('INSERT INTO bindings (id, value) VALUES (?, ?)').run(
      'other-binding',
      encodeLike(value, { ...savedRecord(value), providerId: 'claude' })
    )
    historyRow(
      db,
      codexId,
      1001,
      [
        {
          type: 'tool.started',
          turnId: liveTurnId,
          toolCallId: 'codex-call',
          name: 'probe/show_card',
          kind: 'mcp',
          input: '{}'
        }
      ],
      true
    )
    historyRow(db, codexId, 1002, [completed('codex-call')], true)
    historyRow(
      db,
      'other-binding',
      1003,
      [
        {
          type: 'tool.started',
          turnId: liveTurnId,
          toolCallId: 'claude-call',
          name: 'probe/show_card',
          kind: 'mcp',
          input: '{}'
        },
        completed('claude-call')
      ],
      true
    )
    // The keeper index classifies this row as non-tool. Decoding its
    // deliberately unreadable value would fail the deferred repair.
    historyRow(db, codexId, 1004, [{ type: 'text.completed' }], true)
    db.prepare('UPDATE history SET value = ? WHERE position = 1004').run(
      Buffer.from([0xff])
    )
  } finally {
    db.close()
  }
  expect(version(file)).toBe(8)
  DurableSessionStore.open(directory, { migrate: true }).close()
  expect(version(file)).toBe(sessionStoreVersion)
  const read = new DatabaseSync(file)
  try {
    const events = (position: number) =>
      (
        savedRecord(
          read
            .prepare('SELECT value FROM history WHERE position = ?')
            .get(position)?.['value'] as Uint8Array
        ) as { batch: { display: { event: Record<string, unknown> }[] } }
      ).batch.display.map(item => item.event)
    expect(events(1002)[0]).toEqual({
      at: 1798013859388,
      ...completed('codex-call')
    })
    await prepareHistory(dataDirectory)
    expect(events(1002)).toEqual([
      {
        at: 1798013859388,
        type: 'tool.completed',
        turnId: liveTurnId,
        toolCallId: 'codex-call',
        output: 'Card shown',
        status: 'completed',
        resources: [{ uri: 'file:///notes.md' }],
        page: {
          kind: 'resource',
          server: 'probe',
          tool: 'show_card',
          uri: card,
          display: 'fullscreen'
        }
      }
    ])
    expect(events(1003)[1]).toEqual({
      at: 1798013859388,
      ...completed('claude-call')
    })
  } finally {
    read.close()
  }
})

const historyHex = (db: DatabaseSync): Map<number, string> =>
  new Map(
    db
      .prepare(
        'SELECT position, hex(value) AS v FROM history ORDER BY position'
      )
      .all()
      .map(row => [row['position'] as number, row['v'] as string])
  )

const headHex = (db: DatabaseSync): string =>
  db.prepare('SELECT hex(value) AS v FROM history_head').get()?.['v'] as string

/** One saved raw frame, in the keeper's record shape. */
const rawFrame = (
  db: DatabaseSync,
  bindingId: string,
  position: number,
  frame: unknown
) => {
  db.prepare('INSERT INTO history_raw (position, value) VALUES (?, ?)').run(
    position,
    serialize([
      {
        type: 'raw',
        key: JSON.stringify([
          bindingId,
          'stdio#0',
          'in',
          position,
          0,
          'raw',
          null,
          null
        ]),
        frame
      }
    ])
  )
}

const stuckIds = {
  wrapped: 'call-f359116d-6602-4248-93a5-77dce3901a07-94',
  monitor: 'call-1279f8ab-a3e7-40d2-95d8-30d80061c9a4-49',
  killed: 'call-1a4ddbfb-d2d4-4118-ac80-a1129d30deaf-24',
  open: 'call-still-running',
  settled: 'call-already-closed'
} as const

/**
 * A version-10-shaped Grok (or, when `providerId` is omitted, the fixture's
 * own) store: a stuck use_tool, a monitor whose task finished, a killed
 * monitor, a start the record never ends, and a start that already has its
 * tool.completed. Returns the history positions the repair may rewrite.
 */
const plantStuckTools = (
  db: DatabaseSync,
  providerId?: string
): { bindingId: string; closable: number[] } => {
  const binding = db.prepare('SELECT id, value FROM bindings').get()
  const bindingId = binding?.['id'] as string
  const bindingValue = binding?.['value'] as Uint8Array
  if (providerId !== undefined)
    db.prepare('UPDATE bindings SET value = ? WHERE id = ?').run(
      encodeLike(bindingValue, {
        ...savedRecord(bindingValue),
        providerId
      }),
      bindingId
    )
  const positions: Record<string, number> = {
    [stuckIds.wrapped]: 3101,
    [stuckIds.monitor]: 3102,
    [stuckIds.killed]: 3103,
    [stuckIds.open]: 3104,
    [stuckIds.settled]: 3105
  }
  const start = (id: string, name: string) => {
    const events = [
      {
        type: 'tool.started',
        turnId: liveTurnId,
        toolCallId: id,
        name,
        kind: name === 'use_tool' ? 'mcp' : 'command',
        input: '{}'
      }
    ]
    if (id === stuckIds.settled)
      events.push({
        type: 'tool.completed',
        turnId: liveTurnId,
        toolCallId: id,
        name,
        kind: 'command',
        input: ''
      })
    historyRow(db, bindingId, positions[id] ?? 0, events)
  }
  start(stuckIds.wrapped, 'use_tool')
  start(stuckIds.monitor, 'monitor')
  start(stuckIds.killed, 'monitor')
  start(stuckIds.open, 'monitor')
  start(stuckIds.settled, 'monitor')
  // A different provider's row that names the same call. The repair must
  // not rewrite it.
  db.prepare('INSERT INTO bindings (id, value) VALUES (?, ?)').run(
    'other-binding',
    encodeLike(bindingValue, {
      ...savedRecord(bindingValue),
      providerId: 'claude'
    })
  )
  historyRow(db, 'other-binding', 3106, [
    {
      type: 'tool.started',
      turnId: liveTurnId,
      toolCallId: stuckIds.wrapped,
      name: 'use_tool',
      kind: 'mcp',
      input: '{}'
    }
  ])
  const tick = (id: string) => ({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        status: 'completed',
        title: 'monitor',
        rawOutput: { type: 'monitor', exit_code: 0, output: 'tick' }
      }
    }
  })
  rawFrame(db, bindingId, 3201, {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: stuckIds.wrapped,
        status: 'completed',
        rawOutput: {
          type: 'MCP',
          tool_name: 'send_word',
          server_name: 'app',
          output: { OkayOutput: '{"ok":true}' }
        }
      }
    }
  })
  rawFrame(db, bindingId, 3202, tick(stuckIds.monitor))
  rawFrame(db, bindingId, 3203, {
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: {
      update: {
        sessionUpdate: 'background_tasks',
        tasks: [
          {
            status: 'running',
            kind: 'monitor',
            output_file: `/tmp/terminal/monitor-${stuckIds.monitor}.log`
          },
          {
            status: 'running',
            kind: 'monitor',
            output_file: `/tmp/terminal/monitor-${stuckIds.open}.log`
          }
        ]
      }
    }
  })
  rawFrame(db, bindingId, 3204, {
    jsonrpc: '2.0',
    method: '_x.ai/task_completed',
    params: {
      update: {
        sessionUpdate: 'task_completed',
        task_snapshot: {
          kind: 'monitor',
          completed: true,
          exit_code: 0,
          signal: null,
          output: 'DONE',
          output_file: `/tmp/terminal/monitor-${stuckIds.monitor}.log`
        }
      }
    }
  })
  rawFrame(db, bindingId, 3205, {
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: {
      update: {
        sessionUpdate: 'background_tasks',
        tasks: [
          {
            status: 'failed',
            signal: 'killed',
            kind: 'monitor',
            ended_at: '2026-12-27T09:29:11.140463+00:00',
            output_file: `/tmp/terminal/monitor-${stuckIds.killed}.log`
          }
        ]
      }
    }
  })
  rawFrame(db, bindingId, 3206, tick(stuckIds.open))
  openTools(db, Object.values(stuckIds))
  return { bindingId, closable: [3101, 3102, 3103] }
}

const eventsAt = (
  db: DatabaseSync,
  position: number
): Record<string, unknown>[] => {
  const row = decodeSavedValue(
    db.prepare('SELECT value FROM history WHERE position = ?').get(position)?.[
      'value'
    ] as Uint8Array
  ) as { batch: { display: { event: Record<string, unknown> }[] } }
  return row.batch.display.map(item => item.event)
}

test.each([
  false,
  true
])('Grok candidate recovery repairs saved tools before connecting (repair fails: %s)', async failRepair => {
  const dataDirectory = await copyOfFixture()
  await prepareHistory(dataDirectory)
  const sessionId = 'fixture-session' as SessionId
  const files = migrationFiles(dataDirectory)
  const directory = files.incarnation(sessionId, fakeIncarnation)
  const definition = {
    ...fixtureDefinition(
      sessionId,
      fakeIncarnation,
      { folder: dataDirectory },
      { tools: [], hash: 'none' }
    ),
    providerId: grokProviderId
  }
  DurableSessionStore.create(directory, definition).close()
  const file = join(directory, 'session.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.prepare('UPDATE history_head SET value = ?').run(serialize({}))
    plantStuckTools(db)
    db.exec('PRAGMA user_version = 10')
  } finally {
    db.close()
  }
  const { index, store, close } = files.openActive(sessionId)
  const from = store.definition.incarnation
  try {
    index.saveReplacement({
      input: {
        sessionId,
        operationId: fakeIncarnation,
        expected: {
          incarnation: from,
          historyRevision: store.historyRevision()
        },
        mode: { kind: 'fresh' },
        historyChange: null
      },
      definition,
      result: { from, to: fakeIncarnation, status: 'confirmed' },
      step: 'candidate-spawned'
    })
  } finally {
    close()
  }
  const host = keeperHost.createKeeperHost({
    directory: dataDirectory,
    socketRoot: testSocketRoot(dataDirectory),
    nodeBinary: process.execPath,
    keeperBinary: 'unused',
    providers: [{ ...fakeProvider(), id: grokProviderId }]
  })
  const stoppedAtReconnect = new Error('Fixture ends at the Keeper reconnect.')
  let reachedReconnect = false
  const connect = vi
    .spyOn(keeperClient, 'connectKeeper')
    .mockImplementation(async path => {
      if (path !== directory || reachedReconnect) return null
      reachedReconnect = true
      const store = DurableSessionStore.open(directory)
      try {
        expect(store.pendingHistoryRepairs()).toEqual([])
        expect(store.historySummary().openTools).toEqual(
          new Set([stuckIds.open])
        )
      } finally {
        store.close()
      }
      // This checks the handoff to the Keeper without starting a pump on
      // the synthetic Grok history.
      throw stoppedAtReconnect
    })
  const original = DurableSessionStore.prototype.repairSavedHistory
  const repair = vi
    .spyOn(DurableSessionStore.prototype, 'repairSavedHistory')
    .mockImplementation(function (
      this: DurableSessionStore<import('../../events/values.js').JsonValue>,
      ...args
    ) {
      if (failRepair && this.directory === directory)
        return Promise.reject(Error('injected candidate repair failure'))
      return original.apply(this, args)
    })
  const input = { sessionId, operationId: fakeIncarnation }
  try {
    expect(await host.attach({ lockTimeoutMs: 100 })).toMatchObject({
      restarting: [{ sessionId, step: 'new-spawned' }]
    })
    expect(version(file)).toBe(10)
    if (failRepair) {
      await expect(
        host.continueConversationReplacement(input)
      ).rejects.toMatchObject({
        kind: 'store-migration-failed',
        message: expect.stringContaining('injected candidate repair failure')
      })
      expect(connect.mock.calls.some(([path]) => path === directory)).toBe(
        false
      )
      expect(host.getConversationReplacement(input)?.step).toBe(
        'candidate-spawned'
      )
    } else {
      await expect(
        host.continueConversationReplacement(input)
      ).resolves.toMatchObject({
        refused: { message: stoppedAtReconnect.message }
      })
      expect(repair).toHaveBeenCalledWith(
        'grok-finished-tools',
        expect.any(AbortSignal),
        expect.any(Function)
      )
    }
    expect(version(file)).toBe(sessionStoreVersion)
  } finally {
    await host.release()
    repair.mockRestore()
    connect.mockRestore()
  }
})

test('a failed deferred attach appears in the session view and diagnostics', async () => {
  const dataDirectory = await copyOfFixture()
  await prepareHistory(dataDirectory)
  const sessionId = 'fixture-session' as SessionId
  const files = createSessionFiles({
    sessionsRoot: join(dataDirectory, 'sessions')
  })
  const active = files.active(sessionId)
  const db = new DatabaseSync(join(active, 'session.sqlite'))
  try {
    asGrok(db)
    const state = db.prepare('SELECT value FROM state').get()?.[
      'value'
    ] as Uint8Array
    db.prepare('UPDATE state SET value = ?').run(
      encodeLike(state, { ...savedRecord(state), stopped: false })
    )
    openTools(db, ['known-open-tool'])
    db.exec('PRAGMA user_version = 10')
  } finally {
    db.close()
  }
  const messages: string[] = []
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: testSocketRoot(dataDirectory),
    keeperBinary: '/nonexistent',
    providers: [],
    report(diagnostic) {
      if (diagnostic.sessionId === sessionId) messages.push(diagnostic.message)
    }
  })
  try {
    const before = (await manager.listSessions()).find(
      view => view.sessionId === sessionId
    )
    expect(before?.failure).toBeNull()
    expect((await manager.getSession({ sessionId })).failure).toBeNull()
    await expect(
      manager.stop({ sessionId, commandId: 'deferred-stop' })
    ).rejects.toThrow('No provider is registered with that id.')
    const view = await manager.getSession({ sessionId })
    expect(view).toMatchObject({
      state: 'failed',
      failure: { code: 'provider-not-registered', options: ['restart-agent'] }
    })
    expect(messages).toContain('No provider is registered with that id.')
    expect(
      (await manager.listSessions()).find(item => item.sessionId === sessionId)
        ?.failure
    ).toEqual(view.failure)
  } finally {
    await manager.close()
  }
})

test.skipIf(keeperBinary === null)(
  'a first Stop waits for the deferred Grok attach and interrupts the existing Keeper',
  async () => {
    const base = await mkdtemp(join(testTempRoot(), 'hyper-migrate-stop-'))
    const dataDirectory = join(base, 'data')
    const provider = { ...standIn(base), id: grokProviderId }
    const launch = vi.spyOn(provider.agent, 'launchSpec')
    const options = {
      dataDirectory,
      socketRoot: testSocketRoot(base),
      keeperBinary: keeperBinary!,
      providers: [provider]
    }
    const first = await createTestSessionManager(options)
    let second: Awaited<ReturnType<typeof createTestSessionManager>> | undefined
    try {
      const session = await first.startSession({
        sessionId: 'mid-turn',
        provider: grokProviderId,
        model: 'fake-model',
        folder: base,
        commandId: 'hold-turn',
        text: 'hold'
      })
      await vi.waitFor(async () =>
        expect((await first.getSession(session)).state).toBe('working')
      )
      await first.detach()
      const file = join(
        dataDirectory,
        'sessions',
        session.sessionId,
        'session.sqlite'
      )
      const db = new DatabaseSync(file)
      try {
        openTools(db, ['known-open-tool'])
        db.exec('PRAGMA user_version = 10')
      } finally {
        db.close()
      }
      second = await createTestSessionManager(options)
      await expect(
        second.stop({ ...session, commandId: 'first-stop' })
      ).resolves.toBe('stopped')
      expect(launch).toHaveBeenCalledTimes(1)
      expect((await second.getSession(session)).state).toBe('idle')
    } finally {
      await (second ?? first).stopEverything().catch(() => undefined)
      await second?.close().catch(() => undefined)
      await first.close().catch(() => undefined)
      launch.mockRestore()
      await rm(base, { recursive: true, force: true })
    }
  },
  60_000
)

test.skipIf(keeperBinary === null)(
  'the first record-backed work list reflects the deferred Keeper replay',
  async () => {
    const base = await mkdtemp(join(testTempRoot(), 'hyper-migrate-work-'))
    const dataDirectory = join(base, 'data')
    const bundle = standIn(base)
    const provider = {
      ...bundle,
      id: grokProviderId,
      support: {
        ...bundle.support,
        work: {
          kinds: ['schedule'],
          list: [],
          cancel: [],
          cancelAll: false,
          readOutput: false,
          queuedControls: [],
          survivesRestart: [],
          resumesOnReopen: false
        }
      }
    } satisfies typeof bundle
    const options = {
      dataDirectory,
      socketRoot: testSocketRoot(base),
      keeperBinary: keeperBinary!,
      providers: [provider]
    }
    const first = await createTestSessionManager(options)
    let second: Awaited<ReturnType<typeof createTestSessionManager>> | undefined
    try {
      const session = await first.startSession({
        sessionId: 'buffered-work',
        provider: grokProviderId,
        model: 'fake-model',
        folder: base,
        commandId: 'scheduled-turn',
        text: 'hold-schedule'
      })
      await vi.waitFor(async () =>
        expect((await first.listWork(session)).work).toMatchObject([
          { from: 'record', work: { workId: 'schedule-1' } }
        ])
      )
      await first.detach()
      const directory = join(dataDirectory, 'sessions', session.sessionId)
      const db = new DatabaseSync(join(directory, 'session.sqlite'))
      try {
        openTools(db, ['known-open-tool'])
        db.exec('PRAGMA user_version = 10')
      } finally {
        db.close()
      }

      const keeper = await keeperClient.connectKeeper(directory)
      if (keeper === null) throw new Error('The fixture Keeper is missing.')
      const timeout = setTimeout(() => keeper.close(), 5_000)
      let sawDurableEnd = false
      try {
        writeFileSync(join(base, 'go'), '')
        let seen = ''
        let endedAt: number | undefined
        for await (const item of keeper.watch(0)) {
          if (
            item.type === 'entry' &&
            item.entry.kind === 'bytes' &&
            item.entry.dir === 'in' &&
            endedAt === undefined
          ) {
            seen += Buffer.from(item.entry.bytes).toString()
            if (seen.includes('"type":"work.ended"'))
              endedAt = item.entry.stamp.seq
          } else if (
            item.type === 'durable' &&
            item.seq !== null &&
            endedAt !== undefined &&
            item.seq >= endedAt
          ) {
            sawDurableEnd = true
            break
          }
        }
      } finally {
        clearTimeout(timeout)
        keeper.close()
      }
      expect(sawDurableEnd).toBe(true)
      second = await createTestSessionManager(options)
      expect(await second.listWork(session)).toEqual({ work: [] })
    } finally {
      await (second ?? first).stopEverything().catch(() => undefined)
      await second?.close().catch(() => undefined)
      await first.close().catch(() => undefined)
      await rm(base, { recursive: true, force: true })
    }
  },
  60_000
)

test('a deferred Grok repair keeps summary changes written while it yields', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  DurableSessionStore.open(directory, { migrate: true }).close()
  const db = new DatabaseSync(file)
  try {
    plantStuckTools(db, grokProviderId)
    db.exec('PRAGMA user_version = 10')
    migrateStore(
      db,
      10,
      sessionStoreVersion,
      () => undefined,
      storeSession(directory)
    )
    const repair = repairGrokFinishedTools(db)
    expect(repair.next().done).toBe(false)

    const writer = new DatabaseSync(file)
    try {
      const bytes = writer.prepare('SELECT value FROM history_head').get()?.[
        'value'
      ] as Uint8Array
      const head = savedRecord(bytes)
      writer.prepare('UPDATE history_head SET value = ?').run(
        encodeLike(bytes, {
          ...head,
          lastCompletedTurn: 'completed-during-repair',
          openTools: new Set([
            ...(head['openTools'] as Set<string>),
            'opened-during-repair'
          ])
        })
      )
    } finally {
      writer.close()
    }
    while (!repair.next().done) {}
    const head = savedRecord(
      db.prepare('SELECT value FROM history_head').get()?.[
        'value'
      ] as Uint8Array
    )
    expect(head['lastCompletedTurn']).toBe('completed-during-repair')
    expect(head['openTools']).toEqual(
      new Set([stuckIds.open, 'opened-during-repair'])
    )
  } finally {
    db.close()
  }
})

test.each([
  false,
  true
])('step 11 closes finished Grok tools and leaves a running tool open (chunked raw: %s)', async chunked => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  DurableSessionStore.open(directory, { migrate: true }).close()
  const db = new DatabaseSync(file)
  const { closable } = plantStuckTools(db, grokProviderId)
  const before = historyHex(db)
  db.exec('PRAGMA user_version = 10')
  db.close()
  DurableSessionStore.open(directory, { migrate: true }).close()
  const stillSaved = new DatabaseSync(file, { readOnly: true })
  try {
    expect(historyHex(stillSaved)).toEqual(before)
  } finally {
    stillSaved.close()
  }
  if (chunked) {
    const writer = new DatabaseSync(file)
    try {
      const position = 3201
      const value = writer
        .prepare('SELECT value FROM history_raw WHERE position = ?')
        .get(position)?.['value'] as Uint8Array
      const frames = deserialize(value)
      frames[0].frame.padding = '0'.repeat(100_000)
      const bytes = serialize(frames)
      writer.exec('BEGIN')
      const manifest = new RawHistoryCodec(writer).encode(bytes)
      if (manifest === undefined)
        throw Error('expected the repair fixture to use chunks')
      writer
        .prepare(
          'UPDATE history_raw SET value = ?, codec = ? WHERE position = ?'
        )
        .run(manifest, chunkedRawHistory, position)
      writer.exec('COMMIT')
    } finally {
      writer.close()
    }
  }
  await prepareHistory(dataDirectory)
  const store = DurableSessionStore.open(directory)
  try {
    expect(store.historySummary().openTools).toEqual(new Set([stuckIds.open]))
  } finally {
    store.close()
  }
  const read = new DatabaseSync(file)
  try {
    expect(version(file)).toBe(sessionStoreVersion)
    const after = historyHex(read)
    const changed = [...after.keys()].filter(
      position => after.get(position) !== before.get(position)
    )
    expect(changed).toEqual(closable)
    expect(eventsAt(read, 3101)).toEqual([
      expect.objectContaining({
        type: 'tool.started',
        toolCallId: stuckIds.wrapped
      }),
      expect.objectContaining({
        type: 'tool.completed',
        toolCallId: stuckIds.wrapped,
        status: 'completed',
        output: ''
      })
    ])
    expect(eventsAt(read, 3102)).toEqual([
      expect.objectContaining({
        type: 'tool.started',
        toolCallId: stuckIds.monitor
      }),
      expect.objectContaining({
        type: 'tool.completed',
        toolCallId: stuckIds.monitor,
        status: 'completed',
        output: 'DONE',
        exitCode: 0
      })
    ])
    expect(eventsAt(read, 3103)).toEqual([
      expect.objectContaining({
        type: 'tool.started',
        toolCallId: stuckIds.killed
      }),
      expect.objectContaining({
        type: 'tool.completed',
        toolCallId: stuckIds.killed,
        status: 'failed'
      })
    ])
    expect(eventsAt(read, 3104)).toEqual([
      expect.objectContaining({
        type: 'tool.started',
        toolCallId: stuckIds.open
      })
    ])
    expect(eventsAt(read, 3105)).toEqual([
      expect.objectContaining({
        type: 'tool.started',
        toolCallId: stuckIds.settled
      }),
      expect.objectContaining({
        type: 'tool.completed',
        toolCallId: stuckIds.settled
      })
    ])
    const history = historyHex(read)
    const head = headHex(read)
    await prepareHistory(dataDirectory)
    expect(historyHex(read)).toEqual(history)
    expect(headHex(read)).toBe(head)
  } finally {
    read.close()
  }
})

test.each([
  0,
  chunkedRawHistory
])('unreadable raw evidence (codec %s) is reported without blocking reads or other repairs', async codec => {
  const dataDirectory = await copyOfFixture()
  const sessionId = 'fixture-session' as SessionId
  const directory = join(dataDirectory, 'sessions', sessionId)
  DurableSessionStore.open(directory, { migrate: true }).close()
  const file = join(directory, 'session.sqlite')
  const writer = new DatabaseSync(file)
  try {
    plantStuckTools(writer, grokProviderId)
    writer
      .prepare(
        'UPDATE history_raw SET value = ?, codec = ? WHERE position = 3201'
      )
      .run(Buffer.from([0xff, 0x10]), codec)
    writer.exec('PRAGMA user_version = 10')
  } finally {
    writer.close()
  }
  DurableSessionStore.open(directory, { migrate: true }).close()
  const report = vi.fn()
  let repair: (() => Promise<void>) | undefined
  const original = keeperHost.createKeeperHost
  const spy = vi
    .spyOn(keeperHost, 'createKeeperHost')
    .mockImplementation(options => {
      const host = original(options)
      repair = () => host.prepareHistory(sessionId)
      return host
    })
  onTestFinished(() => spy.mockRestore())
  const manager = await createTestSessionManager({
    dataDirectory,
    socketRoot: testSocketRoot(dirname(dataDirectory)),
    keeperBinary: 'unused',
    providers: [],
    report
  })
  try {
    await expect(manager.getSession({ sessionId })).resolves.toBeDefined()
    await expect(
      manager.read({ sessionId, raw: false }, () => {})
    ).resolves.toBeDefined()
    expect(
      report.mock.calls.filter(([entry]) =>
        entry.message.includes('skipped unreadable raw history')
      )
    ).toEqual([])
    const untouched = DurableSessionStore.open(directory)
    try {
      expect(untouched.pendingHistoryRepairs()).toContain('grok-finished-tools')
    } finally {
      untouched.close()
    }
    if (repair === undefined) throw Error('Missing fixture host')
    await repair()
    expect(
      report.mock.calls.filter(([entry]) =>
        entry.message.includes('skipped unreadable raw history')
      )
    ).toEqual([
      [
        expect.objectContaining({
          message: expect.stringContaining('row 3201')
        })
      ]
    ])
    const store = DurableSessionStore.open(directory)
    try {
      expect(store.pendingHistoryRepairs()).toEqual([])
      expect(store.historySummary().openTools).toEqual(
        new Set([stuckIds.wrapped, stuckIds.open])
      )
    } finally {
      store.close()
    }
  } finally {
    await manager.close()
  }
})

test('step 11 does not rewrite a store that is not Grok', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  DurableSessionStore.open(directory, { migrate: true }).close()
  const db = new DatabaseSync(file)
  try {
    plantStuckTools(db)
    const history = historyHex(db)
    const head = headHex(db)
    db.exec('PRAGMA user_version = 10')
    migrateStore(
      db,
      10,
      sessionStoreVersion,
      () => undefined,
      storeSession(directory)
    )
    expect(
      Number(db.prepare('PRAGMA user_version').get()?.['user_version'])
    ).toBe(sessionStoreVersion)
    expect(historyHex(db)).toEqual(history)
    expect(headHex(db)).toBe(head)
  } finally {
    db.close()
  }
  const store = DurableSessionStore.open(directory)
  try {
    expect(store.historySummary().openTools).toEqual(
      new Set(Object.values(stuckIds))
    )
  } finally {
    store.close()
  }
})

const taskCompleted = (id: string, output = 'DONE') => ({
  jsonrpc: '2.0',
  method: '_x.ai/task_completed',
  params: {
    update: {
      sessionUpdate: 'task_completed',
      task_snapshot: {
        kind: 'monitor',
        completed: true,
        exit_code: 0,
        output,
        output_file: `/tmp/terminal/monitor-${id}.log`
      }
    }
  }
})

const asGrok = (db: DatabaseSync): { id: string; value: Uint8Array } => {
  const binding = db.prepare('SELECT id, value FROM bindings').get()
  const id = binding?.['id'] as string
  const value = binding?.['value'] as Uint8Array
  db.prepare('UPDATE bindings SET value = ? WHERE id = ?').run(
    encodeLike(value, { ...savedRecord(value), providerId: grokProviderId }),
    id
  )
  return { id, value }
}

test('step 11 ignores a completion before the start, another binding, and an unrelated snapshot', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  DurableSessionStore.open(directory, { migrate: true }).close()
  const id = 'call-noise-does-not-end'
  const db = new DatabaseSync(file)
  const { id: bindingId, value } = asGrok(db)
  historyRow(db, bindingId, 3301, [
    {
      type: 'tool.started',
      turnId: liveTurnId,
      toolCallId: id,
      name: 'monitor',
      kind: 'command',
      input: '{}'
    }
  ])
  rawFrame(db, bindingId, 3000, taskCompleted(id, 'before'))
  rawFrame(db, bindingId, 3302, {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        task_snapshot: {
          completed: true,
          output: 'NO',
          output_file: `/tmp/terminal/monitor-${id}.log`
        }
      }
    }
  })
  db.prepare('INSERT INTO bindings (id, value) VALUES (?, ?)').run(
    'other-binding',
    encodeLike(value, { ...savedRecord(value), providerId: 'claude' })
  )
  rawFrame(db, 'other-binding', 3303, taskCompleted(id, 'other'))
  const before = historyHex(db)
  openTools(db, [id])
  db.exec('PRAGMA user_version = 10')
  db.close()
  DurableSessionStore.open(directory, { migrate: true }).close()
  await prepareHistory(dataDirectory)
  const store = DurableSessionStore.open(directory)
  try {
    expect(store.historySummary().openTools).toEqual(new Set([id]))
  } finally {
    store.close()
  }
  const read = new DatabaseSync(file, { readOnly: true })
  try {
    expect(historyHex(read)).toEqual(before)
  } finally {
    read.close()
  }
})

test('step 11 ignores a finished payload under a method the fold does not read', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  DurableSessionStore.open(directory, { migrate: true }).close()
  const noise = 'call-wrong-method'
  const accepted = 'call-session-update'
  const db = new DatabaseSync(file)
  const { id: bindingId } = asGrok(db)
  const started = (id: string) => ({
    type: 'tool.started',
    turnId: liveTurnId,
    toolCallId: id,
    name: 'monitor',
    kind: 'command',
    input: '{}'
  })
  historyRow(db, bindingId, 3601, [started(noise)])
  historyRow(db, bindingId, 3602, [started(accepted)])
  const hosted = {
    sessionUpdate: 'tool_call_update',
    toolCallId: noise,
    status: 'completed',
    rawOutput: {
      type: 'MCP',
      tool_name: 'send_word',
      server_name: 'app',
      output: { OkayOutput: '{"ok":true}' }
    }
  }
  const tasks = [
    {
      status: 'failed',
      signal: 'killed',
      kind: 'monitor',
      ended_at: '2026-12-27T09:29:11.140463+00:00',
      output_file: `/tmp/terminal/monitor-${noise}.log`
    }
  ]
  rawFrame(db, bindingId, 3603, {
    jsonrpc: '2.0',
    method: 'session/prompt',
    params: { update: hosted }
  })
  rawFrame(db, bindingId, 3604, {
    jsonrpc: '2.0',
    method: '_x.ai/queue/changed',
    params: { update: { sessionUpdate: 'background_tasks', tasks } }
  })
  rawFrame(db, bindingId, 3605, {
    jsonrpc: '2.0',
    method: '_x.ai/session/update',
    params: {
      update: {
        sessionUpdate: 'background_tasks',
        tasks: [
          {
            status: 'completed',
            kind: 'monitor',
            output: 'SEEN',
            output_file: `/tmp/terminal/monitor-${accepted}.log`
          }
        ]
      }
    }
  })
  const noiseBytes = historyHex(db).get(3601)
  openTools(db, [noise, accepted])
  db.exec('PRAGMA user_version = 10')
  db.close()
  DurableSessionStore.open(directory, { migrate: true }).close()
  await prepareHistory(dataDirectory)
  const store = DurableSessionStore.open(directory)
  try {
    expect(store.historySummary().openTools).toEqual(new Set([noise]))
  } finally {
    store.close()
  }
  const read = new DatabaseSync(file, { readOnly: true })
  try {
    expect(historyHex(read).get(3601)).toBe(noiseBytes)
    expect(eventsAt(read, 3601)).toEqual([
      expect.objectContaining({ type: 'tool.started', toolCallId: noise })
    ])
    expect(eventsAt(read, 3602)).toEqual([
      expect.objectContaining({ type: 'tool.started', toolCallId: accepted }),
      expect.objectContaining({
        type: 'tool.completed',
        toolCallId: accepted,
        status: 'completed',
        output: 'SEEN'
      })
    ])
  } finally {
    read.close()
  }
})

test('an earlier completion does not close a later start of the same id', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  DurableSessionStore.open(directory, { migrate: true }).close()
  const id = 'call-reused'
  const db = new DatabaseSync(file)
  const { id: bindingId } = asGrok(db)
  const started = {
    type: 'tool.started',
    turnId: liveTurnId,
    toolCallId: id,
    name: 'monitor',
    kind: 'command',
    input: '{}'
  }
  historyRow(db, bindingId, 3401, [started])
  rawFrame(db, bindingId, 3402, taskCompleted(id, 'first'))
  historyRow(db, bindingId, 3403, [started])
  const later = historyHex(db).get(3403)
  openTools(db, [id])
  db.exec('PRAGMA user_version = 10')
  db.close()
  DurableSessionStore.open(directory, { migrate: true }).close()
  await prepareHistory(dataDirectory)
  const store = DurableSessionStore.open(directory)
  try {
    expect(store.historySummary().openTools).toEqual(new Set([id]))
  } finally {
    store.close()
  }
  const read = new DatabaseSync(file, { readOnly: true })
  try {
    expect(historyHex(read).get(3403)).toBe(later)
    expect(eventsAt(read, 3403)).toEqual([
      expect.objectContaining({ type: 'tool.started', toolCallId: id })
    ])
  } finally {
    read.close()
  }
})

const grokFold = grok({ clientName: 'Hyper test' })
const foldConnection = 'stdio#0' as ConnectionId
const foldIncarnation = 'test' as Incarnation

const foldEntry = (seq: number, value: unknown): RecordEntry => ({
  kind: 'bytes',
  dir: 'in',
  connection: foldConnection,
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

const continued = (body: Body) =>
  grokFold.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId: 'live' as SessionId,
    incarnation: foldIncarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' },
    body
  }).state

const toolEnds = (body: Body, frame: unknown) => {
  const item = foldEntry(1, frame)
  return grokFold.agent.fold
    .apply(continued(body), item, {
      incarnation: foldIncarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation: foldIncarnation,
        connection: foldConnection,
        dir: 'in',
        seq: item.stamp.seq,
        byteOffset
      })
    })
    .out.flatMap(output =>
      output.type === 'event' && output.event['type'] === 'tool.completed'
        ? [output.event]
        : []
    )
}

test('step 11 reads starts from the type index when that index covers the log', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  DurableSessionStore.open(directory, { migrate: true }).close()
  const indexed = 'call-indexed-end'
  const hidden = 'call-not-in-the-index'
  const db = new DatabaseSync(file)
  const { id: bindingId } = asGrok(db)
  const started = (id: string) => ({
    type: 'tool.started',
    turnId: liveTurnId,
    toolCallId: id,
    name: 'monitor',
    kind: 'command',
    input: '{}'
  })
  historyRow(db, bindingId, 3501, [started(indexed)])
  historyRow(db, bindingId, 3502, [started(hidden)])
  rawFrame(db, bindingId, 3503, taskCompleted(indexed, 'indexed'))
  rawFrame(db, bindingId, 3504, taskCompleted(hidden, 'hidden'))
  db.prepare(
    'INSERT INTO history_type (type, position, offset) VALUES (?, ?, ?)'
  ).run('tool.started', 3501, 0)
  const covered = db.prepare('SELECT MAX(position) AS n FROM history').get()?.[
    'n'
  ] as number
  db.prepare('UPDATE history_type_mark SET position = ?').run(covered)
  const hiddenBefore = historyHex(db).get(3502)
  openTools(db, [indexed, hidden])
  db.exec('PRAGMA user_version = 10')
  db.close()
  DurableSessionStore.open(directory, { migrate: true }).close()
  await prepareHistory(dataDirectory)
  const store = DurableSessionStore.open(directory)
  try {
    expect(store.historySummary().openTools).toEqual(new Set([hidden]))
  } finally {
    store.close()
  }
  const read = new DatabaseSync(file, { readOnly: true })
  try {
    expect(eventsAt(read, 3501)).toEqual([
      expect.objectContaining({ type: 'tool.started', toolCallId: indexed }),
      expect.objectContaining({
        type: 'tool.completed',
        toolCallId: indexed,
        output: 'indexed'
      })
    ])
    expect(historyHex(read).get(3502)).toBe(hiddenBefore)
  } finally {
    read.close()
  }
})

test('step 11 drops a repaired call from the settled body, so a reattach does not close it again', async () => {
  const dataDirectory = await copyOfFixture()
  const directory = join(dataDirectory, 'sessions', 'fixture-session')
  const file = join(directory, 'session.sqlite')
  DurableSessionStore.open(directory, { migrate: true }).close()
  const killed = stuckIds.killed
  const body: Body = {
    sessionId: 'vendor-1',
    endedTurnId: liveTurnId,
    socket: { decoders: {}, calls: {} },
    tools: {
      tools: [
        {
          id: killed,
          turnId: liveTurnId,
          helperId: null,
          emitted: '',
          body: {},
          read: null
        }
      ],
      roles: {},
      continues: [killed]
    }
  }
  const notice = {
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: {
      sessionId: 'vendor-1',
      update: {
        sessionUpdate: 'background_tasks',
        tasks: [
          {
            kind: 'monitor',
            status: 'failed',
            signal: 'killed',
            ended_at: '2026-12-27T09:29:11.140463+00:00',
            output_file: `/tmp/terminal/monitor-${killed}.log`
          }
        ]
      }
    }
  }
  expect(toolEnds(body, notice)).toEqual([
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: killed,
      status: 'failed'
    })
  ])
  const db = new DatabaseSync(file)
  plantStuckTools(db, grokProviderId)
  const state = db.prepare('SELECT value FROM state').get()?.[
    'value'
  ] as Uint8Array
  const saved = savedRecord(state)
  const settled = Array.isArray(saved['settled']) ? saved['settled'] : []
  db.prepare('UPDATE state SET value = ?').run(
    encodeLike(state, {
      ...saved,
      settled: [
        ...settled,
        {
          type: 'turn-ended',
          turnId: liveTurnId,
          settled: true,
          body,
          replayFrom: { seq: 1, byteOffset: 0 },
          bodyVersion: 1
        }
      ]
    })
  )
  db.exec('PRAGMA user_version = 10')
  db.close()
  DurableSessionStore.open(directory, { migrate: true }).close()
  await prepareHistory(dataDirectory)
  const read = new DatabaseSync(file)
  try {
    const restored = savedRecord(
      read.prepare('SELECT value FROM state').get()?.['value'] as Uint8Array
    )
    const boundary = (restored['settled'] as { body: Body }[]).at(-1)
    const repaired = boundary?.body
    expect(repaired?.tools?.tools.map(tool => tool.id)).toEqual([])
    expect(repaired?.tools?.stopped).toEqual([killed])
    expect(repaired?.tools?.continues ?? []).toEqual([])
    expect(toolEnds(repaired as Body, notice)).toEqual([])
    const history = historyHex(read)
    const head = headHex(read)
    const stateBytes = Buffer.from(
      read.prepare('SELECT value FROM state').get()?.['value'] as Uint8Array
    )
    await prepareHistory(dataDirectory)
    expect(historyHex(read)).toEqual(history)
    expect(headHex(read)).toBe(head)
    expect(
      Buffer.from(
        read.prepare('SELECT value FROM state').get()?.['value'] as Uint8Array
      ).equals(stateBytes)
    ).toBe(true)
  } finally {
    read.close()
  }
})
