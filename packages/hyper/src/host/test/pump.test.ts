import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { KeeperPort } from '../../keeper/port.js'
import { opId, requestId } from '../../keeper/record.js'
import {
  FakeKeeper,
  incarnation,
  sessionId,
  stdio
} from '../../test/fake-keeper.js'
import { fakeProvider, line } from '../../test/fake-provider.js'
import { CommandInbox } from '../commands.js'
import { MemorySessionLedger } from '../ledger.js'
import type { PumpCommit, PumpStore } from '../pump.js'
import { pump } from '../pump.js'
import { DurableSessionStore } from '../session-store.js'
import { createStartupPhases, withStartupPhases } from '../startup-phases.js'

const store = (overrides?: Partial<PumpStore>): PumpStore => ({
  replayFrom: { seq: 0, byteOffset: 0 },
  savedSeq: null,
  shownKeys: new Set(),
  finalizedItems: new Set(),
  ...overrides
})

const fixture = (
  keeper: FakeKeeper,
  saved = store(),
  epoch = 1,
  port: KeeperPort = keeper.connect(),
  agent = fakeProvider().agent,
  ledger = new MemorySessionLedger(),
  onCommit: () => void = () => {}
) => {
  const controller = new AbortController()
  const commits: PumpCommit<null>[] = []
  const openRequest = vi.fn()
  const closeRequest = vi.fn()
  const unknownWrite = vi.fn()
  const result = pump({
    store: saved,
    keeper: port,
    epoch,
    agent,
    ledger,
    commands: new CommandInbox(),
    start: {
      nodeBinary: process.execPath,
      mode: 'continue',
      sessionId,
      incarnation,
      body: null,
      folder: '/',
      settings: {},
      tools: { hash: '', tools: [] }
    },
    effects: {
      async commit(batch) {
        onCommit()
        commits.push(batch)
      },
      openRequest,
      closeRequest,
      unknownWrite
    },
    signal: controller.signal
  })
  return {
    commits,
    openRequest,
    closeRequest,
    unknownWrite,
    result,
    async stop() {
      controller.abort()
      await expect(result).resolves.toEqual({ ok: true })
    }
  }
}

test('a reported startup counts what a catch-up folded and stops once it is ready', async () => {
  const keeper = new FakeKeeper()
  const rows = [
    line({ type: 'start', turn: 'one' }),
    line({ type: 'end', turn: 'one', settled: true })
  ]
  for (const row of rows) keeper.inbound(row)
  const phases = createStartupPhases()
  const running = withStartupPhases(phases, () => fixture(keeper))
  await vi.waitFor(() => expect(phases.format(1)).toContain('slowest-catch-up'))
  const reported = phases.format(1).split('slowest-catch-up ')[1]
  const bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(row), 0)
  expect(reported).toMatch(
    new RegExp(
      `^session=${sessionId} ms=\\d+\\.\\d rows=2 bytes=${bytes} foldMs=\\d+\\.\\d commitMs=\\d+\\.\\d slices=\\d+ longestSliceMs=\\d+\\.\\d$`
    )
  )
  const commits = running.commits.length
  expect(commits).toBeGreaterThan(0)
  keeper.inbound(line({ type: 'start', turn: 'two' }))
  await vi.waitFor(() =>
    expect(running.commits.length).toBeGreaterThan(commits)
  )
  expect(phases.format(1).split('slowest-catch-up ')[1]).toBe(reported)
  await running.stop()
})

test.each([
  'fold',
  'commit'
] as const)('a catch-up that ends in a failed %s reports how long that took', async failing => {
  const work = (ms: number) => {
    const from = performance.now()
    while (performance.now() - from < ms);
  }
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'start', turn: 'one' }))
  keeper.inbound(line({ type: 'end', turn: 'one', settled: true }))
  const { agent } = fakeProvider()
  let folds = 0
  const phases = createStartupPhases()
  const { result, commits } = withStartupPhases(phases, () =>
    fixture(
      keeper,
      store(),
      1,
      keeper.connect(),
      {
        ...agent,
        fold: {
          ...agent.fold,
          apply(...input: Parameters<typeof agent.fold.apply>) {
            if (failing === 'fold' && ++folds === 2) {
              work(30)
              throw new Error('fold failed')
            }
            return agent.fold.apply(...input)
          }
        }
      },
      undefined,
      () => {
        // After a failed fold this saves the row before it.
        work(200)
        if (failing === 'commit') throw new Error('commit failed')
      }
    )
  )
  if (failing === 'commit')
    await expect(result).rejects.toThrow('commit failed')
  else {
    await expect(result).resolves.toMatchObject({
      failed: { code: 'fold-failed' }
    })
    expect(commits).toHaveLength(1)
  }
  const [, foldMs, commitMs, longest] =
    phases
      .format(1)
      .match(/ foldMs=(\S+) commitMs=(\S+) slices=\d+ longestSliceMs=(\S+)$/)
      ?.map(Number) ?? []
  expect(commitMs).toBeGreaterThanOrEqual(199)
  expect(longest).toBeGreaterThanOrEqual(199)
  if (failing === 'fold') expect(foldMs).toBeGreaterThanOrEqual(29)
  // The save after a failed fold is not part of the fold. If it were, the fold
  // would take longer than the save however busy the machine is.
  expect(foldMs).toBeLessThan(commitMs!)
})

test('replay rebuilds relay sends but Keeper receipts decide whether they are written again', async () => {
  const makeAgent = (relay: string) => {
    const base = fakeProvider().agent
    return {
      ...base,
      fold: {
        ...base.fold,
        apply(
          state: Parameters<typeof base.fold.apply>[0],
          entry: Parameters<typeof base.fold.apply>[1],
          context: Parameters<typeof base.fold.apply>[2]
        ) {
          const result = base.fold.apply(state, entry, context)
          if (entry.kind !== 'bytes' || entry.dir !== 'in') return result
          const frame = JSON.parse(Buffer.from(entry.bytes).toString()) as {
            type?: string
          }
          return frame.type === 'relay-start'
            ? {
                ...result,
                out: [
                  ...result.out,
                  {
                    type: 'send' as const,
                    actionId: 'relay',
                    connection: stdio,
                    bytes: Buffer.from(relay)
                  }
                ]
              }
            : result
        }
      }
    }
  }
  const writtenKeeper = new FakeKeeper()
  writtenKeeper.inbound('{"type":"relay-start"}\n')
  const oldWriter = writtenKeeper.connect()
  await oldWriter.identify()
  const lease = await oldWriter.acquire(1, 1)
  await oldWriter.write(lease, {
    connection: stdio,
    opId: opId.send(incarnation, 'relay'),
    bytes: Buffer.from('legacy relay')
  })
  writtenKeeper.completeNext('written')
  await oldWriter.release(lease)
  writtenKeeper.calls.length = 0
  const replay = fixture(
    writtenKeeper,
    store(),
    2,
    writtenKeeper.connect(),
    makeAgent('new relay')
  )
  await vi.waitFor(() => expect(replay.commits.length).toBeGreaterThan(0))
  await replay.stop()
  expect(writtenKeeper.calls).toEqual([])

  const missingKeeper = new FakeKeeper()
  missingKeeper.inbound('{"type":"relay-start"}\n')
  const retry = fixture(
    missingKeeper,
    store(),
    1,
    missingKeeper.connect(),
    makeAgent('new relay')
  )
  await vi.waitFor(() =>
    expect(missingKeeper.calls.some(call => call.type === 'write')).toBe(true)
  )
  const finalEntry = missingKeeper.record.at(-1)
  expect(
    finalEntry?.kind === 'bytes' ? Buffer.from(finalEntry.bytes) : null
  ).toEqual(Buffer.from('new relay'))
  await retry.stop()
})

test('host tool results are committed once at their recorded position', async () => {
  const keeper = new FakeKeeper()
  const agent = fakeProvider().agent
  const report = {
    type: 'host-tools-result' as const,
    commandId: 'change',
    tools: { hash: 'new', tools: [] },
    result: { kind: 'applied' as const }
  }
  let folded = 0
  agent.fold.apply = state => {
    folded++
    return { state, out: [report] }
  }
  keeper.inbound('{}\n')
  const first = fixture(keeper, store(), 1, keeper.connect(), agent)
  await vi.waitFor(() =>
    expect(first.commits.flatMap(batch => batch.hostTools ?? [])).toEqual([
      report
    ])
  )
  const savedSeq = first.commits.at(-1)?.savedSeq
  if (savedSeq === undefined) throw new Error('missing cursor')
  await first.stop()
  const beforeReplay = folded
  const replay = fixture(
    keeper,
    store({ savedSeq }),
    2,
    keeper.connect(),
    agent
  )
  await vi.waitFor(() => expect(folded).toBeGreaterThan(beforeReplay))
  await replay.stop()
  expect(replay.commits.flatMap(batch => batch.hostTools ?? [])).toEqual([])
})

test('catch-up saves folded display before a provider problem without dispatching work', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'send', id: 'open' }))
  keeper.inbound(
    line({ type: 'event', item: 'item', text: 'before the problem' })
  )
  keeper.inbound(line({ type: 'request', id: 1, turn: 'turn', timeout: 0 }))
  keeper.inbound(line({ type: 'problem' }))
  const host = fixture(keeper)
  await expect(host.result).resolves.toMatchObject({
    failed: { code: 'fake-problem' },
    options: ['restart-agent']
  })
  expect(host.commits).toEqual([
    expect.objectContaining({
      display: [
        expect.objectContaining({
          event: expect.objectContaining({ text: 'before the problem' })
        })
      ]
    })
  ])
  expect(host.openRequest).not.toHaveBeenCalled()
  expect(keeper.calls).toEqual([])
})

test('reconcile sends missing intents, retries not-written and waits for queued ones', async () => {
  const keeper = new FakeKeeper()
  const old = keeper.connect()
  await old.identify()
  const lease = await old.acquire(1, 1)
  for (const id of ['written', 'retry', 'queued', 'missing']) {
    keeper.inbound(line({ type: 'send', id }))
  }
  for (const [name, outcome] of [
    ['written', 'written'],
    ['retry', 'not-written'],
    ['queued', null]
  ] as const) {
    await old.write(lease, {
      connection: stdio,
      opId: opId.send(incarnation, name),
      bytes: Buffer.from(name)
    })
    if (outcome !== null) keeper.completeNext(outcome)
  }
  await old.release(lease)
  keeper.calls.length = 0
  const host = fixture(keeper, store(), 2)
  await vi.waitFor(() =>
    expect(keeper.calls.map(call => call.opId)).toEqual([
      opId.send(incarnation, 'retry'),
      opId.send(incarnation, 'missing')
    ])
  )
  await host.stop()
  const replay = fixture(keeper, store(), 3)
  await vi.waitFor(() => expect(replay.commits.length).toBeGreaterThan(0))
  await replay.stop()
  expect(keeper.calls).toHaveLength(2)
})

test('a request closed by its turn ending during catch-up is never dispatched', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'request', id: 1, turn: 'turn' }))
  keeper.inbound(line({ type: 'end', turn: 'turn' }))
  const host = fixture(keeper)
  await vi.waitFor(() => expect(host.commits).toHaveLength(1))
  expect(host.openRequest).not.toHaveBeenCalled()
  await host.stop()
})

test('a deleted replay prefix requires restarting the agent', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'send', id: 'lost' }))
  const old = keeper.connect()
  await old.identify()
  const lease = await old.acquire(1, 1)
  await old.ack(lease, { through: 0, opIdFloor: 1 })
  await old.release(lease)
  const host = fixture(keeper, store(), 2)
  await expect(host.result).resolves.toMatchObject({
    failed: { code: 'replay-unavailable' },
    options: ['restart-agent']
  })
  expect(keeper.calls).toEqual([])
})

test('live retries a definite zero-byte write under the same op ID', async () => {
  const keeper = new FakeKeeper()
  const host = fixture(keeper)
  keeper.inbound(line({ type: 'send', id: 'live' }))
  try {
    await vi.waitFor(() => expect(keeper.calls).toHaveLength(1))
    keeper.completeNext('not-written')
    await vi.waitFor(() => expect(keeper.calls).toHaveLength(2))
    keeper.completeNext('written')
    expect(keeper.calls[0]).toEqual(keeper.calls[1])
  } finally {
    await host.stop()
  }
})

test('raw frames have their own store route and approvals keep the provider payload', async () => {
  const keeper = new FakeKeeper()
  const raw = { type: 'raw', text: 'vendor trace' } as const
  const subject = {
    subject: { type: 'command', command: 'echo hi' },
    choices: ['allow', 'deny']
  }
  keeper.inbound(line(raw))
  const seq = keeper.inbound(line({ type: 'approval', id: 4, subject }))
  const host = fixture(keeper)
  const id = requestId({
    incarnation,
    connection: stdio,
    vendorRequestId: 4,
    firstSeen: { incarnation, connection: stdio, dir: 'in', seq, byteOffset: 0 }
  })
  await vi.waitFor(() => {
    expect(host.openRequest).toHaveBeenCalledWith(
      id,
      expect.objectContaining({ kind: 'approval', subject }),
      { approvalId: id, at: expect.any(Number) }
    )
  })
  expect(host.commits.flatMap(batch => batch.display)).toEqual([])
  expect(host.commits.flatMap(batch => batch.raw)).toEqual([
    expect.objectContaining({ type: 'raw', frame: raw })
  ])
  await host.stop()
})

test('crash after saving a settled batch keeps the written receipt until the queued command reconciles', async () => {
  const keeper = new FakeKeeper()
  const prior = keeper.connect()
  await prior.identify()
  const lease = await prior.acquire(1, 1)
  const directory = mkdtempSync(join(tmpdir(), 'hyper-trim-crash-'))
  const bundle = fakeProvider()
  let durableStore = DurableSessionStore.create<null>(directory, {
    sessionId,
    providerId: bundle.id,
    incarnation,
    settings: {},
    declaredTools: { hash: '', tools: [] },

    bodyVersion: 1
  })
  try {
    const id = 'surviving-prompt'
    const op = opId.command(incarnation, id, 0)
    const bytes = Buffer.from('prompt')
    await durableStore.ledger.saveCommand({
      id,
      command: { type: 'prompt', text: 'prompt' },
      owningTurnId: null,
      writes: [{ connection: stdio, bytes }]
    })
    await prior.write(lease, { connection: stdio, opId: op, bytes })
    await durableStore.ledger.recordCommandResult(id, { delivery: 'queued' })
    keeper.completeNext('written')
    await prior.release(lease)
    const first = keeper.inbound(
      line({ type: 'end', turn: 'first', settled: true })
    )
    keeper.inbound(line({ type: 'end', turn: 'second', settled: true }))
    const crash = new AbortController()
    const interrupted = keeper.connect()
    const earlyAck = vi.fn(interrupted.ack)
    let saved: PumpCommit<null> | undefined
    const run = (
      port: KeeperPort,
      epoch: number,
      signal: AbortSignal,
      cursor: PumpStore,
      commit: (batch: PumpCommit<null>) => Promise<void>
    ) =>
      pump({
        keeper: port,
        epoch,
        store: cursor,
        ledger: durableStore.ledger,
        commands: new CommandInbox(),
        agent: bundle.agent,
        start: {
          nodeBinary: process.execPath,
          mode: 'continue',
          sessionId,
          incarnation,
          body: null,
          folder: '/',
          settings: {},
          tools: { hash: '', tools: [] }
        },
        effects: {
          commit,
          openRequest() {},
          closeRequest() {},
          unknownWrite() {}
        },
        signal,
        saveOnAbort: true
      })
    await run(
      { ...interrupted, ack: earlyAck },
      2,
      crash.signal,
      store(),
      async batch => {
        await durableStore.commit(batch)
        saved = batch
        crash.abort()
      }
    )
    expect(saved?.ends).toHaveLength(2)
    expect(earlyAck).not.toHaveBeenCalled()
    expect((await durableStore.ledger.getCommand(id))?.result).toEqual({
      delivery: 'queued'
    })

    durableStore.close()
    durableStore = DurableSessionStore.open<null>(directory)
    const resumed = keeper.connect()
    const stop = new AbortController()
    const ack = vi.fn<KeeperPort['ack']>(async (lease, cut) => {
      expect((await durableStore.ledger.getCommand(id))?.result).toEqual({
        delivery: 'written'
      })
      const attempts = keeper.record.filter(
        entry => entry.kind === 'bytes' && entry.opId === op
      )
      expect(attempts).toHaveLength(1)
      await resumed.ack(lease, cut)
    })
    const replay = run(
      { ...resumed, ack },
      3,
      stop.signal,
      durableStore.pumpStore(),
      async () => {}
    )
    try {
      await vi.waitFor(() =>
        expect(ack).toHaveBeenCalledWith(expect.anything(), {
          through: first,
          opIdFloor: first + 1
        })
      )
    } finally {
      stop.abort()
      await expect(replay).resolves.toEqual({ ok: true })
    }
  } finally {
    durableStore.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('reattach resends a complete host tool change with no recorded outcome', async () => {
  const keeper = new FakeKeeper()
  const ledger = new MemorySessionLedger()
  const bytes = Buffer.from(
    '{"kind":"set-host-tools","id":"change","tools":[]}\n'
  )
  await ledger.saveCommand({
    id: 'change',
    command: { type: 'set-host-tools', tools: { hash: 'new', tools: [] } },
    owningTurnId: null,
    writes: [{ connection: stdio, bytes }],
    result: { delivery: 'written' }
  })
  const host = fixture(
    keeper,
    store(),
    1,
    keeper.connect(),
    fakeProvider().agent,
    ledger
  )
  await vi.waitFor(() =>
    expect(keeper.calls.filter(call => call.type === 'write')).toHaveLength(1)
  )
  expect(keeper.record).toContainEqual(
    expect.objectContaining({ kind: 'bytes', dir: 'out', bytes })
  )
  await host.stop()
})
