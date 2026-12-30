import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { PROTOCOL_VERSION } from '../../keeper/protocol.gen.js'
import { opId, requestId } from '../../keeper/record.js'
import type { FoldOutput } from '../../providers/contract.js'
import {
  FakeKeeper,
  incarnation,
  sessionId,
  stdio
} from '../../test/fake-keeper.js'
import { fakeProvider, line } from '../../test/fake-provider.js'
import { createOpenSteers } from '../agent/open-steers.js'
import { CommandInbox } from '../commands.js'
import { MemorySessionLedger } from '../ledger.js'
import type { PumpStore } from '../pump.js'
import { pump } from '../pump.js'
import { DurableSessionStore } from '../session-store.js'

const store: PumpStore = {
  replayFrom: { seq: 0, byteOffset: 0 },
  savedSeq: null,
  shownKeys: new Set(),
  finalizedItems: new Set()
}
const start = {
  nodeBinary: process.execPath,
  mode: 'continue',
  sessionId,
  incarnation,
  body: null,
  folder: '/',
  settings: {},
  tools: { hash: '', tools: [] }
} as const
const wait = () => new Promise<void>(resolve => setTimeout(resolve, 0))

test('abort during durable commit does not admit a send or a tool', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'send', id: 'must-not-send' }))
  keeper.inbound(line({ type: 'request', id: 'tool', turn: 'turn' }))
  let release = () => {}
  let entered = () => {}
  const inCommit = new Promise<void>(resolve => {
    entered = resolve
  })
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const controller = new AbortController()
  const openRequest = vi.fn()
  const result = pump({
    store,
    keeper: keeper.connect(),
    epoch: 1,
    agent: fakeProvider().agent,
    start,
    signal: controller.signal,
    effects: {
      commit: async () => {
        entered()
        await gate
      },
      openRequest,
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  await inCommit
  controller.abort()
  release()
  await expect(result).resolves.toEqual({ ok: true })
  expect(keeper.calls).toEqual([])
  expect(openRequest).not.toHaveBeenCalled()
})

test('commands are encoded once, saved before write and interrupt reaches keeper', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'start', turn: 'turn' }))
  const ledger = new MemorySessionLedger()
  const commands = new CommandInbox()
  const encode = vi.fn(() => [
    { connection: stdio, bytes: Buffer.from('{"kind":"interrupt"}\n') }
  ])
  const agent: ReturnType<typeof fakeProvider>['agent'] = {
    ...fakeProvider().agent,
    driver: { encode }
  }
  const controller = new AbortController()
  const result = pump({
    store,
    keeper: keeper.connect(),
    epoch: 1,
    agent,
    start,
    ledger,
    commands,
    signal: controller.signal,
    effects: {
      commit: async () => {},
      openRequest: () => {},
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  await commands.submit('stop-1', { type: 'interrupt' })
  expect((await ledger.commands())[0]).toMatchObject({
    id: 'stop-1',
    command: { type: 'interrupt' }
  })
  expect(keeper.calls).toContainEqual({
    type: 'write',
    opId: opId.command(incarnation, 'stop-1', 0)
  })
  await commands.submit('stop-1', { type: 'interrupt' })
  expect(encode).toHaveBeenCalledOnce()
  expect(keeper.calls.filter(x => x.type === 'write')).toHaveLength(1)
  controller.abort()
  await result
})

test('tool admission is stored before dispatch and cannot silently rerun after crash', async () => {
  const ledger = new MemorySessionLedger()
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'request', id: 'tool-1', turn: 'turn' }))
  const firstAbort = new AbortController()
  const open = vi.fn()
  const options = {
    store,
    agent: fakeProvider().agent,
    start,
    ledger,
    commands: new CommandInbox(),
    effects: {
      commit: async () => {},
      openRequest: open,
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  }
  const first = pump({
    ...options,
    keeper: keeper.connect(),
    epoch: 1,
    signal: firstAbort.signal
  })
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
  const id = open.mock.calls[0]?.[0]
  expect(await ledger.readTool(id)).toMatchObject({ state: 'dispatched' })
  firstAbort.abort()
  await first
  const secondAbort = new AbortController()
  const recoverTool = vi.fn()
  const secondOpen = vi.fn()
  const second = pump({
    ...options,
    commands: new CommandInbox(),
    keeper: keeper.connect(),
    epoch: 2,
    signal: secondAbort.signal,
    effects: { ...options.effects, openRequest: secondOpen, recoverTool }
  })
  await vi.waitFor(() => expect(recoverTool).toHaveBeenCalledOnce())
  expect(secondOpen).not.toHaveBeenCalled()
  expect(await ledger.readTool(id)).toMatchObject({ state: 'unknown' })
  secondAbort.abort()
  await second
})

test('real Claude permission, cancel and late reply do not admit an automatic reply', async () => {
  const raw = JSON.parse(
    readFileSync(
      new URL('./claude-cancel-fixture.json', import.meta.url),
      'utf8'
    )
  ) as Array<{
    type: string
    request_id?: string
    request?: { subtype?: string }
    response?: { request_id: string }
  }>
  const keeper = new FakeKeeper()
  const base = fakeProvider()
  const original = base.agent.fold
  const agent: ReturnType<typeof fakeProvider>['agent'] = {
    ...base.agent,
    fold: {
      ...original,
      apply(state, entry, ctx) {
        if (entry.kind !== 'bytes' || entry.dir !== 'in')
          return original.apply(state, entry, ctx)
        const frame = JSON.parse(
          Buffer.from(entry.bytes).toString('utf8')
        ) as (typeof raw)[number]
        const id = frame.request_id ?? frame.response?.request_id
        if (id === undefined) return { state, out: [] }
        const request = requestId({
          incarnation,
          connection: stdio,
          vendorRequestId: id,
          firstSeen: {
            incarnation,
            connection: stdio,
            dir: 'in',
            seq: 0,
            byteOffset: 0
          }
        })
        const out: FoldOutput<null>[] = []
        if (frame.request?.subtype === 'can_use_tool')
          out.push(
            {
              type: 'request-opened',
              request,
              what: {
                kind: 'approval',
                origin: { turnId: 'turn', helperId: null, caller: null },
                subject: null
              }
            },
            {
              type: 'send',
              actionId: 'automatic',
              request,
              connection: stdio,
              bytes: Buffer.from('automatic')
            }
          )
        if (frame.type === 'control_cancel_request')
          out.push({ type: 'request-closed', request, how: 'cancelled' })
        return { state, out }
      }
    }
  }
  for (const frame of raw) keeper.inbound(JSON.stringify(frame) + '\n')
  const abort = new AbortController()
  const opened = vi.fn()
  const commit = vi.fn(async () => {})
  const result = pump({
    store,
    keeper: keeper.connect(),
    epoch: 1,
    agent,
    start,
    signal: abort.signal,
    effects: {
      commit,
      openRequest: opened,
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce())
  await wait()
  abort.abort()
  await result
  expect(opened).not.toHaveBeenCalled()
  expect(keeper.calls).toEqual([])
})

test('cancellation appearing at the live tail prevents tool admission', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'request', id: 'tool', turn: 'turn' }))
  const port = keeper.connect()
  let reads = 0
  const live = {
    ...port,
    identify: async () => {
      reads += 1
      if (reads === 4) keeper.inbound(line({ type: 'end', turn: 'turn' }))
      return port.identify()
    }
  }
  const controller = new AbortController()
  const open = vi.fn()
  const ledger = new MemorySessionLedger()
  const commit = vi.fn(async () => {})
  const result = pump({
    store,
    keeper: live,
    epoch: 1,
    agent: fakeProvider().agent,
    start,
    signal: controller.signal,
    ledger,
    commands: new CommandInbox(),
    effects: {
      commit,
      openRequest: open,
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(4))
  await wait()
  expect(open).not.toHaveBeenCalled()
  controller.abort()
  await result
})

test('written commands leave the pending ledger before the record is reclaimed', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'start', turn: 'turn' }))
  const ledger = new MemorySessionLedger()
  const commands = new CommandInbox()
  const controller = new AbortController()
  const agent: ReturnType<typeof fakeProvider>['agent'] = {
    ...fakeProvider().agent,
    driver: {
      encode: () => [{ connection: stdio, bytes: Buffer.from('stop') }]
    }
  }
  const result = pump({
    store,
    keeper: keeper.connect(),
    epoch: 1,
    agent,
    start,
    ledger,
    commands,
    signal: controller.signal,
    effects: {
      commit: async () => {},
      openRequest: () => {},
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  await commands.submit('stop', { type: 'interrupt' })
  keeper.completeNext('written')
  await vi.waitFor(async () => expect(await ledger.commands()).toHaveLength(0))
  controller.abort()
  await result
})

test('saved bytes are reused for a retry', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'start', turn: 'turn' }))
  const ledger = new MemorySessionLedger()
  const commands = new CommandInbox()
  const encode = vi.fn(() => [
    { connection: stdio, bytes: Buffer.from('written') }
  ])
  const agent: ReturnType<typeof fakeProvider>['agent'] = {
    ...fakeProvider().agent,
    driver: { encode }
  }
  const controller = new AbortController()
  const result = pump({
    store,
    keeper: keeper.connect(),
    epoch: 1,
    agent,
    start,
    ledger,
    commands,
    signal: controller.signal,
    effects: {
      commit: async () => {},
      openRequest: () => {},
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  const command = { type: 'steer' as const, text: 'hello' }
  await commands.submit('message', command, 'turn')
  expect(encode).toHaveBeenCalledWith(expect.anything(), command, 'message')
  const saved = await ledger.getCommand('message')
  const write = saved?.writes[0]
  if (write === undefined || !('bytes' in write)) throw Error('missing bytes')
  expect(Buffer.from(write.bytes).toString()).toBe('written')
  await commands.submit('message', command, 'turn')
  expect(encode).toHaveBeenCalledOnce()
  expect((await ledger.getCommand('message'))?.writes).toEqual(saved?.writes)
  controller.abort()
  await result
})

test('a model change after a waiting prompt reaches the keeper after that prompt', async () => {
  const keeper = new FakeKeeper()
  const ledger = new MemorySessionLedger()
  const commands = new CommandInbox()
  const base = fakeProvider().agent
  let ready = false
  let waiting = false
  const agent: typeof base = {
    ...base,
    fold: {
      ...base.fold,
      apply(state, entry, context) {
        if (
          entry.kind === 'bytes' &&
          Buffer.from(entry.bytes).includes(Buffer.from('ready-for-prompt'))
        )
          ready = true
        return base.fold.apply(state, entry, context)
      }
    },
    driver: {
      encode(_state, command) {
        if (command.type === 'prompt' && !ready) {
          waiting = true
          return { wait: 'agent-ready' }
        }
        return [{ connection: stdio, bytes: Buffer.from(`${command.type}\n`) }]
      }
    }
  }
  const controller = new AbortController()
  const running = pump({
    store,
    keeper: keeper.connect(),
    epoch: 1,
    agent,
    start,
    ledger,
    commands,
    signal: controller.signal,
    effects: {
      commit: async () => {},
      openRequest: () => {},
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  try {
    const prompt = commands.submit('waiting-prompt', {
      type: 'prompt',
      text: 'hello'
    })
    await vi.waitFor(() => expect(waiting).toBe(true))
    const model = commands.submit('later-model', {
      type: 'set-model',
      settings: { model: 'next' }
    })
    await wait()
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([])
    keeper.inbound(
      line({ type: 'event', item: 'ready', text: 'ready-for-prompt' })
    )
    await Promise.all([prompt, model])
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([
      { type: 'write', opId: opId.command(incarnation, 'waiting-prompt', 0) },
      { type: 'write', opId: opId.command(incarnation, 'later-model', 0) }
    ])
  } finally {
    controller.abort()
    await running
  }
})

test('a prompt reaching an invisible host is returned unwritten as unavailable', async () => {
  const keeper = new FakeKeeper()
  const commands = new CommandInbox()
  const controller = new AbortController()
  const running = pump({
    store,
    keeper: keeper.connect(),
    epoch: 1,
    agent: fakeProvider().agent,
    start,
    ledger: new MemorySessionLedger(),
    commands,
    signal: controller.signal,
    queueHeld: () => true,
    promptBlocked: () => 'hidden',
    effects: {
      commit: async () => {},
      openRequest: () => {},
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  try {
    await expect(
      commands.submit('prompt', { type: 'prompt', text: 'hello' })
    ).resolves.toMatchObject({
      delivery: 'not-written',
      refused: { code: 'host-releasing' }
    })
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([])
  } finally {
    controller.abort()
    await running
  }
})

test('catch-up preserves an accepted steer when its outbound write was trimmed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-replay-pump-'))
  const durable = DurableSessionStore.create<null>(directory, {
    sessionId,
    providerId: 'fake',
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: { hash: '', tools: [] }
  })
  const keeper = new FakeKeeper()
  const controller = new AbortController()
  try {
    await durable.commit({
      savedSeq: 0,
      activeTurnId: null,
      resume: undefined,
      display: [],
      raw: [],
      ends: [
        {
          type: 'turn-ended',
          turnId: 'turn',
          settled: true,
          body: null,
          replayFrom: { seq: 0, byteOffset: 0 }
        }
      ]
    })
    await durable.ledger.saveCommand({
      id: 'steer',
      command: { type: 'steer', text: 'hello' },
      owningTurnId: 'turn',
      writes: [],
      result: { delivery: 'written', steer: 'accepted' }
    })
    const connection = keeper.connect()
    await connection.identify()
    const lease = await connection.acquire(1, PROTOCOL_VERSION)
    keeper.inbound(
      line({ type: 'steer-result', id: 'steer', outcome: 'accepted' }),
      false
    )
    await connection.note(lease, {
      opId: opId.note(incarnation, 'interrupt-intent', 'stop'),
      bytes: Buffer.from(
        JSON.stringify({
          type: 'interrupt-intent',
          commandId: 'stop',
          reason: 'stop'
        })
      )
    })
    await connection.release(lease)
    const steers = createOpenSteers({
      hasCompletedTurn: id => durable.hasCompletedTurn(id),
      mayStaySilent: true
    })
    const order: string[] = []
    const running = pump({
      store,
      keeper: keeper.connect(),
      epoch: 2,
      agent: fakeProvider().agent,
      start,
      ledger: durable.ledger,
      commands: new CommandInbox(),
      signal: controller.signal,
      effects: {
        commit: async () => {},
        openRequest: () => {},
        closeRequest: () => {},
        unknownWrite: () => {},
        steerObserved(id) {
          order.push('observed')
          const turn = durable.acceptedSteerTurn(id)
          if (turn !== undefined) steers.submitted(id, turn)
        },
        stopIntent(id) {
          order.push('stop')
          for (const steer of steers.stopIntent(id))
            durable.unconfirmedSteer(steer)
        },
        async steerResult(result) {
          order.push('result')
          if (result.type === 'steer-result' && result.outcome === 'accepted')
            steers.accepted(result.commandId)
        }
      }
    })
    await vi.waitFor(() =>
      expect(order).toEqual(['observed', 'stop', 'result'])
    )
    expect(durable.userMessage('steer')?.display).toMatchObject([
      { event: { type: 'message.user', unconfirmed: true } },
      { event: { type: 'message.resolved', outcome: 'unknown' } }
    ])
    expect(durable.unconfirmedSteer('steer')).toBeUndefined()
    controller.abort()
    await running
  } finally {
    controller.abort()
    durable.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a damaged saved steer is reported and the pump continues', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-damaged-steer-'))
  let durable: DurableSessionStore<null> | undefined =
    DurableSessionStore.create<null>(directory, {
      sessionId,
      providerId: 'fake',
      incarnation,
      bodyVersion: 1,
      settings: {},
      declaredTools: { hash: '', tools: [] }
    })
  const controller = new AbortController()
  try {
    await durable!.ledger.saveCommand({
      id: 'damaged',
      command: { type: 'steer', text: 'x' },
      owningTurnId: 'turn',
      writes: [],
      result: { delivery: 'written', steer: 'accepted' }
    })
    durable!.close()
    durable = undefined
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.prepare('UPDATE commands SET value = ? WHERE key = ?').run(
        Uint8Array.of(0),
        'damaged'
      )
    } finally {
      db.close()
    }
    durable = DurableSessionStore.open<null>(directory)
    const keeper = new FakeKeeper()
    keeper.inbound(
      line({ type: 'steer-result', id: 'damaged', outcome: 'accepted' })
    )
    keeper.inbound(
      line({ type: 'event', item: 'after', text: 'still running' })
    )
    const reported = vi.fn()
    const committed = vi.fn()
    const running = pump({
      store,
      keeper: keeper.connect(),
      epoch: 1,
      agent: fakeProvider().agent,
      start,
      signal: controller.signal,
      effects: {
        commit: async batch => {
          if (batch.display.some(item => item.type === 'event')) committed()
        },
        openRequest: () => {},
        closeRequest: () => {},
        unknownWrite: () => {},
        steerObserved: id => {
          durable?.acceptedSteerTurn(id)
        },
        unreadableCommand: reported,
        steerResult: async () => {}
      }
    })
    await vi.waitFor(() => expect(committed).toHaveBeenCalled())
    expect(reported).toHaveBeenCalledWith('damaged', expect.anything())
    controller.abort()
    await running
  } finally {
    controller.abort()
    durable?.close()
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100
    })
  }
})

test('a stop that cancels a waiting prompt is folded before the next command is encoded', async () => {
  const keeper = new FakeKeeper()
  const commands = new CommandInbox()
  const base = fakeProvider().agent
  let held = true
  let waiting = false
  const agent: typeof base = {
    ...base,
    fold: {
      ...base.fold,
      apply(state, entry, context) {
        // What held the prompt back is dropped when the cancel is read.
        if (
          entry.kind === 'note' &&
          JSON.parse(Buffer.from(entry.bytes).toString()).type ===
            'prompt-wait-cancelled'
        )
          held = false
        return base.fold.apply(state, entry, context)
      }
    },
    driver: {
      encode(_state, command) {
        if (command.type === 'prompt' && held) {
          waiting = true
          return { wait: 'agent-ready' }
        }
        return [{ connection: stdio, bytes: Buffer.from(`${command.type}\n`) }]
      }
    }
  }
  const controller = new AbortController()
  const running = pump({
    store,
    keeper: keeper.connect(),
    epoch: 1,
    agent,
    start,
    ledger: new MemorySessionLedger(),
    commands,
    signal: controller.signal,
    effects: {
      commit: async () => {},
      openRequest: () => {},
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  try {
    const first = commands.submit('first', { type: 'prompt', text: 'hello' })
    await vi.waitFor(() => expect(waiting).toBe(true))
    expect(commands.cancelAgentWait('stop-1')).toBe(true)
    await expect(first).resolves.toMatchObject({
      refused: { code: 'cancelled' }
    })
    await expect(
      commands.submit('second', { type: 'prompt', text: 'again' })
    ).resolves.toMatchObject({ delivery: 'queued' })
    expect(
      keeper.calls.filter(call => call.type === 'note' || call.type === 'write')
    ).toEqual([
      {
        type: 'note',
        opId: opId.note(incarnation, 'prompt-wait-cancelled', 'stop-1')
      },
      { type: 'write', opId: opId.command(incarnation, 'second', 0) }
    ])
  } finally {
    controller.abort()
    await running
  }
})
