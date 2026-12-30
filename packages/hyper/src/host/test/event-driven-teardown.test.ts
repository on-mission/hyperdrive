import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, type Mock, test, vi } from 'vitest'
import type { JsonValue } from '../../events/values.js'
import { spawnKeeper } from '../../keeper/client.js'
import type { KeeperPort, Lease } from '../../keeper/port.js'
import { opId } from '../../keeper/record.js'
import {
  FakeKeeper,
  incarnation,
  sessionId,
  stdio
} from '../../test/fake-keeper.js'
import {
  fakeProvider,
  fixtureDefinition,
  line
} from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'
import { createKeeperHost } from '../host.js'
import { DurableSessionStore } from '../session-store.js'

const connectKeeper = vi.hoisted(() => vi.fn())
const openClient = vi.hoisted(() => vi.fn())
vi.mock('../../keeper/client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../keeper/client.js')>()),
  connectKeeper,
  openClient,
  spawnKeeper: vi.fn()
}))

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const undo of cleanup.splice(0).reverse()) await undo()
})

const fixture = async () => {
  const directory = await mkdtemp(join(testTempRoot(), 'hedt-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const session = join(directory, 'sessions', sessionId)
  DurableSessionStore.create(
    session,
    fixtureDefinition(
      sessionId,
      incarnation,
      { folder: directory },
      { tools: [], hash: 'none' }
    )
  ).close()
  const keeper = new FakeKeeper()
  const provider = fakeProvider()
  provider.agent.driver.encode = () => [
    { connection: stdio, bytes: Buffer.from('input') }
  ]
  const stopKeeper = vi.fn(async () => {})
  // No process has this pid, so a stopped Keeper counts as gone.
  const running = { pid: 2_147_483_647 }
  /** `change` applies to the connection that attaches, not to later ones. */
  const attach = async (
    change: (port: KeeperPort) => object = () => ({}),
    onFailure: () => void = () => {}
  ) => {
    let attaching = true
    const closed = Promise.withResolvers<never>()
    void closed.promise.catch(() => undefined)
    connectKeeper.mockImplementation(async () => {
      const port = keeper.connect()
      return {
        ...port,
        descriptor: { keeper: running },
        stop: stopKeeper,
        ...(attaching
          ? {
              ...change(port),
              close: (reason: unknown) => closed.reject(reason)
            }
          : { close() {} })
      }
    })
    const host = createKeeperHost({
      directory,
      socketRoot: directory,
      keeperBinary: 'unused',
      nodeBinary: process.execPath,
      providers: [provider],
      onFailure
    })
    cleanup.push(() => host.release().catch(() => undefined))
    const result = await host.attach({ lockTimeoutMs: 100 })
    expect(result.attached).toEqual([sessionId])
    attaching = false
    return { host, closed: closed.promise }
  }
  return { keeper, attach, session, stopKeeper, directory, running }
}
const writes = (keeper: FakeKeeper) =>
  keeper.record.filter(entry => entry.kind === 'bytes' && entry.dir === 'out')

test('a write whose reply release interrupts is settled by the next host and never written twice', async () => {
  const { keeper, attach } = await fixture()
  const written = Promise.withResolvers<void>()
  let closed: Promise<never>
  const first = await attach(port => ({
    write: async (...args: Parameters<KeeperPort['write']>) => {
      await port.write(...args)
      written.resolve()
      return closed
    }
  }))
  closed = first.closed
  const sent = first.host.send({
    sessionId,
    id: 'prompt',
    command: { type: 'prompt', text: 'once' }
  })
  const refused = expect(sent).rejects.toMatchObject({
    kind: 'hyper-unavailable'
  })
  await written.promise
  await first.host.release()
  await refused

  const { host } = await attach()
  expect(writes(keeper)).toHaveLength(1)
  await expect(host.answerReceipt(sessionId, 'prompt')).resolves.toMatchObject({
    delivery: 'queued'
  })
  keeper.completeNext('written')
  await vi.waitFor(async () =>
    expect(await host.answerReceipt(sessionId, 'prompt')).toMatchObject({
      delivery: 'written'
    })
  )
  expect(writes(keeper)).toHaveLength(1)
})

test('release keeps the folder and its history readers until a commit in progress is saved', async () => {
  const { keeper, attach, directory } = await fixture()
  const { host } = await attach()
  const committing = Promise.withResolvers<void>()
  const allow = Promise.withResolvers<void>()
  cleanup.push(async () => allow.resolve())
  const commit = DurableSessionStore.prototype.commit
  vi.spyOn(DurableSessionStore.prototype, 'commit').mockImplementationOnce(
    async function (this: DurableSessionStore<JsonValue>, ...args) {
      committing.resolve()
      await allow.promise
      return commit.apply(this, args)
    }
  )
  const reader = host.trackHistoryRead(sessionId)
  const pending = keeper.inbound(
    line({ type: 'event', item: 'late', text: 'late' })
  )
  await committing.promise
  const releasing = host.release()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(() => reader.assertOpen()).not.toThrow()
  const waiting = createKeeperHost({
    directory,
    socketRoot: 'unused',
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    providers: []
  })
  await expect(waiting.attach({ lockTimeoutMs: 0 })).resolves.toHaveProperty(
    'lockHeldBy'
  )
  allow.resolve()
  await releasing
  expect(() => reader.assertOpen()).toThrow()

  const next = await attach()
  expect(next.host.sessionSnapshot({ sessionId }).savedSeq).toBe(pending)
})

test('a send that fails on a request returns when one opens and the agent then stays silent', async () => {
  const { keeper, attach } = await fixture()
  const { host } = await attach()
  const sent = host.send({
    sessionId,
    id: 'prompt',
    command: { type: 'prompt', text: 'hello' },
    idleOnly: true,
    failOnRequest: true
  })
  await vi.waitFor(() => expect(writes(keeper)).toHaveLength(1))
  keeper.inbound(line({ type: 'approval', id: 1, subject: 'run' }))
  await expect(sent).resolves.toMatchObject({ delivery: 'queued' })
  expect(host.interactiveRequest(sessionId)).toBe('approval')
})

test.each([
  'holdQueue',
  'recheckWaits'
] as const)('a steer still undecided when its turn ended stops waiting at a later Stop (%s)', async wake => {
  const { keeper, attach } = await fixture()
  const { host } = await attach()
  keeper.inbound(line({ type: 'start', turn: 'turn' }))
  await vi.waitFor(() =>
    expect(host.sessionSnapshot({ sessionId }).activeTurnId).toBe('turn')
  )
  let stopped = false
  const settled = vi.fn()
  const sent = host.send({
    sessionId,
    id: 'steer',
    owningTurnId: 'turn',
    command: { type: 'steer', text: 'hello' },
    stopRequested: () => stopped
  })
  void sent.then(settled, settled)
  await vi.waitFor(() => expect(writes(keeper)).toHaveLength(1))
  keeper.inbound(line({ type: 'end', turn: 'turn', settled: true }))
  await vi.waitFor(() =>
    expect(host.sessionSnapshot({ sessionId }).activeTurnId).toBeNull()
  )
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(settled).not.toHaveBeenCalled()
  stopped = true
  host[wake](sessionId)
  await expect(sent).resolves.toMatchObject({ delivery: 'unknown' })
})

test.each([
  'restart',
  'replace'
] as const)('%s saves a row recorded during the commit in progress', async how => {
  const { keeper, attach, session } = await fixture()
  const { host } = await attach()
  const resumable = keeper.inbound(
    line({ type: 'vendor-session', handle: 'conversation' })
  )
  await vi.waitFor(() =>
    expect(host.sessionSnapshot({ sessionId }).savedSeq).toBe(resumable)
  )
  const committing = Promise.withResolvers<void>()
  const allow = Promise.withResolvers<void>()
  cleanup.push(async () => allow.resolve())
  const commit = DurableSessionStore.prototype.commit
  vi.spyOn(DurableSessionStore.prototype, 'commit').mockImplementationOnce(
    async function (this: DurableSessionStore<JsonValue>, ...args) {
      committing.resolve()
      await allow.promise
      return commit.apply(this, args)
    }
  )
  keeper.inbound(line({ type: 'event', item: 'first', text: 'first' }))
  await committing.promise
  vi.mocked(spawnKeeper).mockRejectedValue(new Error('no new agent here'))
  const { definition, expected } = host.sessionSnapshot({ sessionId })
  const abort = vi.spyOn(AbortController.prototype, 'abort')
  // Only what the old agent said matters here: no new agent can start.
  const ending = (
    how === 'restart'
      ? host.restartAgent({ sessionId, force: true })
      : host.replaceConversation({
          sessionId,
          operationId: 'operation',
          expected,
          target: definition,
          mode: { kind: 'relaunch' },
          historyChange: { kind: 'replacement' }
        })
  ).then(
    () => undefined,
    () => undefined
  )
  await vi.waitFor(() => expect(abort).toHaveBeenCalled())
  keeper.inbound(line({ type: 'event', item: 'late', text: 'late' }))
  allow.resolve()
  await ending
  const store = DurableSessionStore.open<JsonValue>(session)
  try {
    expect(
      store
        .history()
        .flatMap(row => (row.type === 'batch' ? row.batch.display : []))
        .map(({ event }) => event['text'])
        .filter(text => text !== undefined)
    ).toEqual(['first', 'late'])
  } finally {
    store.close()
  }
})

test.each([
  'write',
  'release'
] as const)('stopAgent completes although Keeper never answers a %s', async call => {
  const { keeper, attach, session, stopKeeper } = await fixture()
  const reached = Promise.withResolvers<void>()
  let closed: Promise<never>
  const attached = await attach(port => ({
    // Keeper carries the call out. Only closing the client ends the wait.
    [call]: async (...args: never[]) => {
      await (port[call] as (...args: never[]) => Promise<unknown>)(...args)
      reached.resolve()
      return closed
    }
  }))
  const { host } = attached
  closed = attached.closed
  const sent = host.send({
    sessionId,
    id: 'prompt',
    command: { type: 'prompt', text: 'once' }
  })
  if (call === 'write') await reached.promise
  else await sent
  const late = keeper.inbound(
    line({ type: 'event', item: 'late', text: 'late' })
  )
  await expect(host.stopAgent({ sessionId })).resolves.toEqual({ ok: true })
  await expect(sent).resolves.toMatchObject({ delivery: 'queued' })
  expect(stopKeeper).toHaveBeenCalledOnce()
  expect(writes(keeper)).toHaveLength(1)
  const store = DurableSessionStore.open<JsonValue>(session)
  try {
    expect(store.state().savedSeq).toBe(late)
    expect((await store.ledger.getCommand('prompt'))?.result).toMatchObject({
      delivery: 'queued'
    })
  } finally {
    store.close()
  }
})

test('stopAgent saves a row recorded during the commit in progress, then stops the Keeper', async () => {
  const { keeper, attach, stopKeeper } = await fixture()
  const { host } = await attach()
  const committing = Promise.withResolvers<void>()
  const allow = Promise.withResolvers<void>()
  cleanup.push(async () => allow.resolve())
  const commit = DurableSessionStore.prototype.commit
  vi.spyOn(DurableSessionStore.prototype, 'commit').mockImplementationOnce(
    async function (this: DurableSessionStore<JsonValue>, ...args) {
      committing.resolve()
      await allow.promise
      return commit.apply(this, args)
    }
  )
  keeper.inbound(line({ type: 'event', item: 'first', text: 'first' }))
  await committing.promise
  const tail = keeper.inbound(
    line({ type: 'event', item: 'after-first', text: 'must be saved' })
  )
  const stopping = host.stopAgent({ sessionId })
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(stopKeeper).not.toHaveBeenCalled()
  allow.resolve()
  await expect(stopping).resolves.toEqual({ ok: true })
  expect(stopKeeper).toHaveBeenCalledOnce()
  expect(host.sessionSnapshot({ sessionId }).savedSeq).toBe(tail)
})

const texts = (session: string) => {
  const store = DurableSessionStore.open<JsonValue>(session)
  try {
    return store
      .history()
      .flatMap(row => (row.type === 'batch' ? row.batch.display : []))
      .map(({ event }) => event['text'])
      .filter(text => text !== undefined)
  } finally {
    store.close()
  }
}

test.each([
  'the connection',
  'the watch'
])('a stop whose last save loses %s leaves the Keeper alone, and the next stop saves the rest', async lost => {
  const { keeper, attach, session, stopKeeper } = await fixture()
  const { host } = await attach()
  const saved = keeper.inbound(
    line({ type: 'event', item: 'first', text: 'first' })
  )
  await vi.waitFor(() =>
    expect(host.sessionSnapshot({ sessionId }).savedSeq).toBe(saved)
  )
  const connect = connectKeeper.getMockImplementation()!
  connectKeeper.mockImplementation(async () => {
    // Recorded once the agent's own connection is no longer read.
    keeper.inbound(line({ type: 'event', item: 'late', text: 'late' }))
    if (lost === 'the connection') throw new Error('it was lost')
    return {
      ...(await connect()),
      watch: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(new Error('it was lost'))
        })
      })
    }
  })
  // The agent's own connection reads nothing more from here on.
  const abort = vi.spyOn(AbortController.prototype, 'abort')
  await expect(host.stopAgent({ sessionId })).resolves.toMatchObject({
    refused: { message: expect.stringContaining('it was lost') }
  })
  expect(abort).toHaveBeenCalled()
  expect(stopKeeper).not.toHaveBeenCalled()
  expect(texts(session)).toEqual(['first'])

  connectKeeper.mockImplementation(connect)
  stopKeeper.mockImplementation(async () => {
    expect(texts(session)).toEqual(['first', 'late'])
  })
  await expect(host.stopAgent({ sessionId })).resolves.toEqual({ ok: true })
  expect(stopKeeper).toHaveBeenCalledOnce()
  expect(texts(session)).toEqual(['first', 'late'])
})

test('a stop is refused while the rows after an exit are out of reach, and the next one saves them', async () => {
  const { keeper, attach, session, stopKeeper } = await fixture()
  const { host } = await attach()
  const saved = keeper.inbound(
    line({ type: 'event', item: 'first', text: 'first' })
  )
  await vi.waitFor(() =>
    expect(host.sessionSnapshot({ sessionId }).savedSeq).toBe(saved)
  )
  const connect = connectKeeper.getMockImplementation()!
  connectKeeper.mockImplementation(async () => {
    keeper.exit()
    keeper.inbound(line({ type: 'event', item: 'late', text: 'late' }))
    const port = await connect()
    return {
      ...port,
      // Ends cleanly right after the exit row.
      async *watch(from: number) {
        for await (const item of port.watch(from)) {
          yield item
          if (item.type === 'entry' && item.entry.kind === 'exit') return
        }
      }
    }
  })
  await expect(host.stopAgent({ sessionId })).resolves.toMatchObject({
    refused: { code: expect.any(String) }
  })
  expect(stopKeeper).not.toHaveBeenCalled()

  connectKeeper.mockImplementation(connect)
  await expect(host.stopAgent({ sessionId })).resolves.toEqual({ ok: true })
  expect(stopKeeper).toHaveBeenCalledOnce()
  expect(texts(session)).toEqual(['first', 'late'])
})

test("a stop that begins before the ended agent's own stop is sent saves the late row, and the Keeper is stopped once", async () => {
  const { keeper, attach, session, stopKeeper } = await fixture()
  const { host } = await attach(port => ({
    // Ends cleanly once the exit row is durable, as Keeper does.
    async *watch(from: number) {
      let exited = false
      for await (const item of port.watch(from)) {
        yield item
        if (exited && item.type === 'durable') return
        exited ||= item.type === 'entry' && item.entry.kind === 'exit'
      }
    }
  }))
  const atStop: string[][] = []
  stopKeeper.mockImplementation(async () => {
    atStop.push(texts(session) as string[])
  })
  const identifying = Promise.withResolvers<void>()
  const allow = Promise.withResolvers<void>()
  cleanup.push(async () => allow.resolve())
  const connect = connectKeeper.getMockImplementation()!
  connectKeeper.mockClear()
  connectKeeper.mockImplementationOnce(async () => {
    const port = await connect()
    return {
      ...port,
      identify: async () => {
        identifying.resolve()
        await allow.promise
        return port.identify()
      }
    }
  })
  keeper.inbound(line({ type: 'event', item: 'first', text: 'first' }))
  keeper.exit()
  await identifying.promise

  keeper.inbound(line({ type: 'event', item: 'late', text: 'late' }))
  const abort = vi.spyOn(AbortController.prototype, 'abort')
  const stopping = host.stopAgent({ sessionId })
  await vi.waitFor(() => expect(abort).toHaveBeenCalled())
  allow.resolve()
  await expect(stopping).resolves.toEqual({ ok: true })
  expect(connectKeeper).toHaveBeenCalledTimes(2)
  expect(atStop).toEqual([['first', 'late']])
  expect(texts(session)).toEqual(['first', 'late'])
})

test('a write the old connection lands just before the next stop takes over is saved', async () => {
  const { keeper, attach, session, stopKeeper } = await fixture()
  let old: { port: KeeperPort; lease: Lease } | undefined
  const { host } = await attach(port => ({
    acquire: async (...args: Parameters<KeeperPort['acquire']>) => {
      const lease = await port.acquire(...args)
      old = { port, lease }
      return lease
    }
  }))
  const saved = keeper.inbound(
    line({ type: 'event', item: 'first', text: 'first' })
  )
  await vi.waitFor(() =>
    expect(host.sessionSnapshot({ sessionId }).savedSeq).toBe(saved)
  )
  const connect = connectKeeper.getMockImplementation()!
  connectKeeper.mockRejectedValue(new Error('it was lost'))
  await expect(host.stopAgent({ sessionId })).resolves.toMatchObject({
    refused: { message: 'it was lost' }
  })

  let landed: number | undefined
  connectKeeper.mockImplementation(async () => {
    const port = await connect()
    return {
      ...port,
      acquire: async (...args: Parameters<KeeperPort['acquire']>) => {
        landed ??= (
          await old!.port.write(old!.lease, {
            connection: stdio,
            opId: opId.command(incarnation, 'old', 0),
            bytes: Buffer.from('input')
          })
        ).seq
        return port.acquire(...args)
      }
    }
  })
  await expect(host.stopAgent({ sessionId })).resolves.toEqual({ ok: true })
  expect(stopKeeper).toHaveBeenCalledOnce()
  expect(landed).toBeGreaterThan(saved)
  const store = DurableSessionStore.open<JsonValue>(session)
  try {
    expect(store.state().savedSeq).toBe(landed)
  } finally {
    store.close()
  }
})

test('deleting after a failed stop saves the late row before the Keeper stops', async () => {
  const { keeper, attach, session, stopKeeper } = await fixture()
  const { host } = await attach()
  const saved = keeper.inbound(
    line({ type: 'event', item: 'first', text: 'first' })
  )
  await vi.waitFor(() =>
    expect(host.sessionSnapshot({ sessionId }).savedSeq).toBe(saved)
  )
  const connect = connectKeeper.getMockImplementation()!
  connectKeeper.mockImplementation(async () => {
    keeper.inbound(line({ type: 'event', item: 'late', text: 'late' }))
    throw new Error('it was lost')
  })
  await expect(host.stopAgent({ sessionId })).resolves.toMatchObject({
    refused: { message: 'it was lost' }
  })
  expect(texts(session)).toEqual(['first'])

  connectKeeper.mockImplementation(connect)
  let atStop: unknown
  stopKeeper.mockImplementation(async () => {
    atStop = texts(session)
  })
  await expect(host.deleteSession({ sessionId })).resolves.toEqual({ ok: true })
  expect(stopKeeper).toHaveBeenCalledOnce()
  expect(atStop).toEqual(['first', 'late'])
  expect(existsSync(session)).toBe(false)
})

test('the last save reads only the rows not saved yet, however long the open turn is', async () => {
  const { keeper, attach, session } = await fixture()
  const { host } = await attach()
  keeper.inbound(line({ type: 'start', turn: 'turn' }))
  let saved = 0
  for (let i = 0; i < 50; i++)
    saved = keeper.inbound(
      line({ type: 'event', item: `item-${i}`, text: `${i}` })
    )
  await vi.waitFor(() =>
    expect(host.sessionSnapshot({ sessionId }).savedSeq).toBe(saved)
  )
  const connect = connectKeeper.getMockImplementation()!
  const watched: number[] = []
  let late: number | undefined
  connectKeeper.mockImplementation(async () => {
    const port = await connect()
    late ??= keeper.inbound(line({ type: 'event', item: 'late', text: 'late' }))
    return {
      ...port,
      watch: (from: number) => {
        watched.push(from)
        return port.watch(from)
      }
    }
  })
  await expect(host.stopAgent({ sessionId })).resolves.toMatchObject({
    ok: true
  })
  expect(watched[0]).toBeGreaterThan(saved)
  expect(watched).toHaveLength(1)
  expect(texts(session).slice(-2)).toEqual(['49', 'late'])
})

/**
 * Sends a prompt, then exits. Its write ends only after the watch has. While
 * `lost`, no other watch works, over this connection or a later one.
 */
const exitBeforeOutcome = async (
  lost: boolean,
  after: (
    keeper: FakeKeeper,
    stopKeeper: Mock<() => Promise<void>>,
    running: { pid: number }
  ) => void = keeper => {
    keeper.completeNext('written')
  },
  release: Partial<Pick<KeeperPort, 'release'>> = {}
) => {
  const { keeper, attach, session, stopKeeper, running } = await fixture()
  const saved = async () => {
    const store = DurableSessionStore.open<JsonValue>(session)
    try {
      return {
        seq: store.state().savedSeq,
        delivery: (await store.ledger.getCommand('prompt'))?.result?.delivery
      }
    } finally {
      store.close()
    }
  }
  const atStop: Awaited<ReturnType<typeof saved>>[] = []
  stopKeeper.mockImplementation(async () => {
    atStop.push(await saved())
  })
  const watch = { lost, count: 0 }
  const onFailure = vi.fn()
  const { host } = await attach(
    port => ({
      ...release,
      async *watch(from: number) {
        watch.count += 1
        if (watch.count > 1 && lost) throw new Error('it was lost')
        let exited = false
        for await (const item of port.watch(from)) {
          yield item
          if (item.type === 'entry' && item.entry.kind === 'exit') exited = true
          if (exited && item.type === 'durable' && watch.count === 1) {
            after(keeper, stopKeeper, running)
            return
          }
        }
      }
    }),
    onFailure
  )
  const close = vi.fn()
  const connect = connectKeeper.getMockImplementation()!
  connectKeeper.mockImplementation(async () => {
    // A stopped Keeper has removed its socket.
    if (atStop.length > 0)
      throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    const port = await connect()
    return {
      ...port,
      ...release,
      close,
      watch: (from: number) => {
        watch.count += 1
        if (watch.lost) throw new Error('it was lost')
        return port.watch(from)
      }
    }
  })
  // A restart needs a conversation to resume.
  keeper.inbound(line({ type: 'vendor-session', handle: 'conversation' }))
  await host.send({
    sessionId,
    id: 'prompt',
    command: { type: 'prompt', text: 'once' }
  })
  const outcome = { seq: keeper.exit() + 1, delivery: 'written' }
  await vi.waitFor(() => expect(watch.count).toBeGreaterThan(1))
  return {
    host,
    keeper,
    stopKeeper,
    atStop,
    outcome,
    onFailure,
    watch,
    saved,
    running,
    close
  }
}

test('how a write ended is saved when Keeper records it after the exit', async () => {
  const { atStop, outcome, onFailure } = await exitBeforeOutcome(false)
  await vi.waitFor(() => expect(atStop).toEqual([outcome]))
  expect(onFailure).not.toHaveBeenCalled()
})

test('a last save that fails once is retried with no call from the consumer', async () => {
  const { atStop, outcome, onFailure, watch, keeper } =
    await exitBeforeOutcome(true)
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalled())
  watch.lost = false
  await vi.waitFor(() => expect(atStop).toEqual([outcome]), { timeout: 3000 })
  expect(writes(keeper)).toHaveLength(1)
})

test.each([
  { lost: false, watches: 2 },
  { lost: true, watches: 4 }
])('a stop refused after the last save is retried without reading again (retried save: $lost)', async ({
  lost,
  watches
}) => {
  const { stopKeeper, atStop, outcome, watch, onFailure } =
    await exitBeforeOutcome(lost, (keeper, stopKeeper) => {
      stopKeeper.mockRejectedValueOnce(new Error('refused'))
      keeper.completeNext('written')
    })
  if (lost) {
    await vi.waitFor(() => expect(watch.count).toBe(3))
    watch.lost = false
  }
  await vi.waitFor(() => expect(atStop).toEqual([outcome]), { timeout: 3000 })
  expect(stopKeeper).toHaveBeenCalledTimes(2)
  expect(watch.count).toBe(watches)
  expect(onFailure).not.toHaveBeenCalledWith(
    sessionId,
    expect.objectContaining({ code: 'keeper-stop-failed' }),
    expect.anything()
  )
})

test.each([
  { lost: false, release: 'works' },
  { lost: false, release: 'fails' },
  { lost: true, release: 'fails' }
])('a last save the provider cannot fold is reported once and not retried (after a lost one: $lost, release $release)', async ({
  lost,
  release
}) => {
  const { host, stopKeeper, atStop, outcome, onFailure, watch } =
    await exitBeforeOutcome(
      lost,
      keeper => void keeper.inbound(line({ type: 'problem' })),
      release === 'works'
        ? {}
        : { release: () => Promise.reject(new Error('disconnected')) }
    )
  if (lost) {
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalled())
    watch.lost = false
  }
  const problems = () =>
    onFailure.mock.calls.filter(
      ([, failure]) => failure.code === 'fake-problem'
    )
  await vi.waitFor(() => expect(problems()).toHaveLength(1), { timeout: 3000 })
  const read = watch.count
  if (!lost) expect(read).toBe(2)
  // The first retry would come at once, and a later one within two seconds.
  await new Promise(resolve => setTimeout(resolve, lost ? 2500 : 100))
  expect(problems()).toHaveLength(1)
  expect(watch.count).toBe(read)
  expect(stopKeeper).not.toHaveBeenCalled()
  // The next call ends the Keeper, with the row that failed saved too.
  await expect(host.stopAgent({ sessionId })).resolves.toEqual({ ok: true })
  expect(atStop.map(({ seq }) => seq)).toEqual([outcome.seq])
})

/** A retried Stop was acknowledged, and its Keeper has not exited yet. */
const exitingAfterRetry = async () => {
  openClient.mockReset()
  openClient.mockImplementation(async () => ({ close() {} }))
  const exit = await exitBeforeOutcome(false, (keeper, stopKeeper, running) => {
    running.pid = process.pid
    stopKeeper.mockRejectedValueOnce(new Error('refused'))
    keeper.completeNext('written')
  })
  const gone = () => {
    exit.running.pid = 2_147_483_647
  }
  cleanup.push(async () => gone())
  await vi.waitFor(() => expect(exit.atStop).toEqual([exit.outcome]))
  await vi.waitFor(() => expect(openClient).toHaveBeenCalled())
  return { ...exit, gone }
}

test.each([
  { call: 'stopAgent', step: 'identify' },
  { call: 'stopAgent', step: 'acquire' },
  { call: 'deleteSession', step: 'acquire' }
] as const)('$call closes a retried stop still waiting for the reply to $step, and stops the Keeper once itself', async ({
  call,
  step
}) => {
  const waiting = Promise.withResolvers<void>()
  const close = vi.fn()
  const { host, stopKeeper, atStop, outcome, onFailure } =
    await exitBeforeOutcome(false, (keeper, stopKeeper) => {
      stopKeeper.mockImplementationOnce(async () => {
        const connect = connectKeeper.getMockImplementation()!
        let late = async () => {}
        connectKeeper.mockImplementationOnce(async () => {
          const port = await connect()
          const closed = Promise.withResolvers<never>()
          void closed.promise.catch(() => undefined)
          return {
            ...port,
            [step]: (...args: Parameters<KeeperPort['acquire']>) => {
              if (step === 'acquire') late = () => port.acquire(...args)
              waiting.resolve()
              return closed.promise
            },
            close: () => {
              close()
              closed.reject(new Error('closed'))
            }
          }
        })
        connectKeeper.mockImplementationOnce(async () => {
          const port = await connect()
          return {
            ...port,
            // Keeper grants the closed connection's request only now.
            identify: async () => {
              const identity = await port.identify()
              await late()
              late = async () => {}
              return identity
            }
          }
        })
        throw new Error('refused')
      })
      keeper.completeNext('written')
    })
  await waiting.promise
  await expect(host[call]({ sessionId })).resolves.toMatchObject({ ok: true })
  expect(close).toHaveBeenCalled()
  // The refused one, then the one from the call.
  expect(stopKeeper).toHaveBeenCalledTimes(2)
  expect(atStop).toEqual([outcome])
  expect(onFailure).not.toHaveBeenCalled()
})

/** The Keeper accepted a retried Stop, and has not replied yet. */
const retryAwaitingReply = async () => {
  openClient.mockReset()
  openClient.mockImplementation(async () => ({ close() {} }))
  const reply = Promise.withResolvers<void>()
  cleanup.push(async () => reply.resolve())
  const exit = await exitBeforeOutcome(false, (keeper, stopKeeper, running) => {
    running.pid = process.pid
    const accept = stopKeeper.getMockImplementation()!
    stopKeeper.mockRejectedValueOnce(new Error('refused'))
    stopKeeper.mockImplementationOnce(async () => {
      await accept()
      await reply.promise
    })
    keeper.completeNext('written')
  })
  await vi.waitFor(() => expect(exit.atStop).toEqual([exit.outcome]))
  return { ...exit, reply }
}

test.each([
  'stopAgent',
  'deleteSession'
] as const)('%s joins a retried stop the Keeper has not replied to, then waits for its exit', async call => {
  const { host, stopKeeper, onFailure, reply, running, close } =
    await retryAwaitingReply()
  const connects = connectKeeper.mock.calls.length
  const closes = close.mock.calls.length
  const ended = vi.fn()
  const taking: Promise<unknown> = host[call]({ sessionId })
  void taking.then(ended, ended)
  const pause = () => new Promise(resolve => setTimeout(resolve, 100))
  await pause()
  expect(connectKeeper).toHaveBeenCalledTimes(connects)
  expect(close).toHaveBeenCalledTimes(closes)
  reply.resolve()
  await pause()
  expect(ended).not.toHaveBeenCalled()
  running.pid = 2_147_483_647
  await expect(taking).resolves.toMatchObject({ ok: true })
  expect(stopKeeper).toHaveBeenCalledTimes(2)
  expect(onFailure).not.toHaveBeenCalled()
})

test('release closes the connection of a retried stop the Keeper has not replied to', async () => {
  const { host, close } = await retryAwaitingReply()
  const closes = close.mock.calls.length
  await host.release()
  expect(close).toHaveBeenCalledTimes(closes + 1)
})

test('release ends the wait for a Keeper to exit after a retried stop', async () => {
  const { host } = await exitingAfterRetry()
  await host.release()
  const polls = openClient.mock.calls.length
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(openClient.mock.calls.length).toBeLessThanOrEqual(polls + 1)
})

test('a stop that takes over from a retried one waits for the Keeper to exit', async () => {
  const { host, stopKeeper, onFailure, gone } = await exitingAfterRetry()
  const ended = vi.fn()
  const stop = host.stopAgent({ sessionId })
  void stop.then(ended, ended)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(ended).not.toHaveBeenCalled()
  gone()
  await expect(stop).resolves.toEqual({ ok: true })
  const polls = openClient.mock.calls.length
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(openClient).toHaveBeenCalledTimes(polls)
  expect(stopKeeper).toHaveBeenCalledTimes(2)
  expect(onFailure).not.toHaveBeenCalled()
})

test('a stop takes over from the retries of a last save', async () => {
  const { host, keeper, stopKeeper, atStop, outcome, onFailure, watch } =
    await exitBeforeOutcome(true)
  await vi.waitFor(() => expect(watch.count).toBeGreaterThan(2))
  await vi.waitFor(() =>
    expect(onFailure).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({ code: 'watch-closed' }),
      expect.anything()
    )
  )
  expect(stopKeeper).not.toHaveBeenCalled()
  watch.lost = false
  await expect(host.stopAgent({ sessionId })).resolves.toEqual({ ok: true })
  expect(atStop).toEqual([outcome])
  expect(writes(keeper)).toHaveLength(1)
})

test('a new message after a failed last save settles the old one and is written once', async () => {
  const { host, keeper, atStop, outcome, watch, saved } =
    await exitBeforeOutcome(true)
  await vi.waitFor(() => expect(watch.count).toBeGreaterThan(2))
  watch.lost = false
  const next = new FakeKeeper()
  vi.mocked(spawnKeeper).mockImplementation(async input => {
    const port = next.connect()
    next.inbound(line({ type: 'vendor-session', handle: 'conversation' }))
    next.inbound(line({ type: 'resume-status', status: 'confirmed' }))
    return {
      ...port,
      identify: async () => ({
        ...(await port.identify()),
        incarnation: input.incarnation
      }),
      stop: async () => {},
      close() {}
    } as never
  })
  await expect(
    host.send({
      sessionId,
      id: 'new',
      command: { type: 'prompt', text: 'twice' }
    })
  ).resolves.toMatchObject({ delivery: 'queued' })
  expect(atStop).toEqual([outcome])
  expect((await saved()).delivery).toBe('written')
  expect(writes(keeper)).toHaveLength(1)
  expect(writes(next)).toHaveLength(1)
})
