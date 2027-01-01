import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { KeeperPort } from '../../keeper/port.js'
import { opId, requestId } from '../../keeper/record.js'
import type { EncodedAction } from '../../providers/contract.js'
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
import { CommandInbox } from '../commands.js'
import { MemorySessionLedger } from '../ledger.js'
import type { PumpEffects } from '../pump.js'
import { pump } from '../pump.js'
import { DurableSessionStore } from '../session-store.js'

const encoded = [{ connection: stdio, bytes: Buffer.from('command') }]
const turnStart = line({ type: 'start', turn: 'turn' })
const turnEnd = line({ type: 'end', turn: 'turn' })
const tool = line({ type: 'request', id: 'callback', turn: 'turn' })

const host = (
  keeper: FakeKeeper,
  input: {
    port?: KeeperPort
    ledger?: MemorySessionLedger
    effects?: Partial<PumpEffects<null>>
    epoch?: number
    queueHeld?: () => boolean
    recoverPromptReceiptsOnly?: boolean
    onReady?: () => void
    deferredCommands?: NonNullable<
      Parameters<typeof pump>[0]['deferredCommands']
    >
    handoff?: () => string
    actions?: readonly EncodedAction[]
    agent?: ReturnType<typeof fakeProvider>['agent']
  } = {}
) => {
  const ledger = input.ledger ?? new MemorySessionLedger()
  const commands = new CommandInbox()
  const controller = new AbortController()
  const effects = {
    commit: vi.fn(async () => {}),
    openRequest: vi.fn(),
    closeRequest: vi.fn(),
    commandUpdated: vi.fn(),
    unknownWrite: vi.fn(),
    stall: vi.fn(),
    ...input.effects
  }
  const result = pump({
    store: {
      replayFrom: { seq: 0, byteOffset: 0 },
      savedSeq: null,
      shownKeys: new Set(),
      finalizedItems: new Set()
    },
    keeper: input.port ?? keeper.connect(),
    recoverPromptReceiptsOnly: input.recoverPromptReceiptsOnly === true,
    epoch: input.epoch ?? 1,
    agent: input.agent ?? {
      ...fakeProvider().agent,
      driver: { encode: () => input.actions ?? encoded }
    },
    ...(input.handoff === undefined ? {} : { handoff: input.handoff }),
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
    effects,
    ledger,
    commands,
    ...(input.onReady === undefined ? {} : { onReady: input.onReady }),
    ...(input.deferredCommands === undefined
      ? {}
      : { deferredCommands: input.deferredCommands }),
    ...(input.queueHeld === undefined ? {} : { queueHeld: input.queueHeld }),
    signal: controller.signal
  })
  return {
    commands,
    effects,
    ledger,
    result,
    async stop() {
      controller.abort()
      await result
    },
    abort: (reason?: unknown) => controller.abort(reason)
  }
}

test('Stop during deferred submission leaves the saved prompt pending until release', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-deferred-stop-'))
  const store = DurableSessionStore.create(
    root,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  const keeper = new FakeKeeper()
  const ledger = new MemorySessionLedger()
  const deferred = {
    id: 'deferred-stop',
    command: { type: 'prompt', text: 'saved for the next host' } as const,
    owningTurnId: null,
    queued: undefined
  }
  store.queueCommand(deferred, 1)
  const marking = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  const mark = ledger.markCommandSubmitted.bind(ledger)
  vi.spyOn(ledger, 'markCommandSubmitted').mockImplementationOnce(async id => {
    await mark(id)
    marking.resolve()
    await resume.promise
  })
  let held = false
  const session = host(keeper, {
    ledger,
    epoch: 2,
    queueHeld: () => held,
    onReady: ready.resolve,
    deferredCommands: {
      next: (idle, at, admit) => store.nextDeferredCommand(2, idle, at, admit),
      finish: (id, result, at) => store.finishDeferredCommand(id, result, at)
    }
  })
  try {
    await marking.promise
    held = true
    resume.resolve()
    await ready.promise
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([])
    expect(store.deferredResult(deferred)).toEqual({ delivery: 'queued' })
    expect(store.hasPendingDeferredCommands()).toBe(true)
    expect((await ledger.getCommand(deferred.id))?.result).toEqual({
      delivery: 'not-written'
    })
    held = false
    session.commands.notify()
    await vi.waitFor(() =>
      expect(keeper.calls.filter(call => call.type === 'write')).toEqual([
        { type: 'write', opId: opId.command(incarnation, deferred.id, 0) }
      ])
    )
  } finally {
    resume.resolve()
    await session.stop()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a deferred prompt whose write is interrupted stays pending for the next host', async () => {
  const keeper = new FakeKeeper()
  const ledger = new MemorySessionLedger()
  const id = 'deferred'
  const port = keeper.connect()
  const writing = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<never>()
  let next = true
  const finish = vi.fn()
  const session = host(keeper, {
    ledger,
    port: {
      ...port,
      write: async (...args) => {
        await port.write(...args)
        writing.resolve()
        return reply.promise
      }
    },
    deferredCommands: {
      next: () => {
        if (!next) return undefined
        next = false
        return {
          id,
          command: { type: 'prompt', text: 'deferred prompt' },
          owningTurnId: null,
          queued: undefined
        }
      },
      finish
    }
  })
  await writing.promise
  const reason = new Error('stopped')
  session.abort(reason)
  reply.reject(reason)
  await session.result
  expect(finish).not.toHaveBeenCalled()
  const saved = await ledger.getCommand(id)
  expect(saved?.unsubmitted).toBeUndefined()
  expect(saved?.result).toBeUndefined()
})

test('Stop during reattach replay keeps a saved prompt unwritten and retryable', async () => {
  const keeper = new FakeKeeper()
  const ledger = new MemorySessionLedger()
  const id = 'reattach-stop'
  await ledger.saveCommand({
    id,
    command: { type: 'prompt', text: 'saved prompt' },
    owningTurnId: null,
    writes: encoded,
    unsubmitted: true
  })
  const marking = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  const mark = ledger.markCommandSubmitted.bind(ledger)
  vi.spyOn(ledger, 'markCommandSubmitted').mockImplementationOnce(async id => {
    await mark(id)
    marking.resolve()
    await resume.promise
  })
  let held = false
  const session = host(keeper, {
    ledger,
    queueHeld: () => held,
    onReady: ready.resolve
  })
  try {
    await marking.promise
    held = true
    resume.resolve()
    await ready.promise
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([])
    expect((await ledger.getCommand(id))?.result).toEqual({
      delivery: 'not-written'
    })
    // A send waiting for this prompt has to hear that it was not written.
    expect(session.effects.commandUpdated).toHaveBeenCalledWith(id, {
      delivery: 'not-written'
    })
    held = false
    session.commands.notify()
    await vi.waitFor(() =>
      expect(keeper.calls.filter(call => call.type === 'write')).toEqual([
        { type: 'write', opId: opId.command(incarnation, id, 0) }
      ])
    )
  } finally {
    resume.resolve()
    await session.stop()
  }
})

test('an unwritten startup prompt remains retryable without retaining later Keeper receipts', async () => {
  const keeper = new FakeKeeper()
  const ledger = new MemorySessionLedger()
  const prompt = {
    id: 'never-retried',
    command: { type: 'prompt', text: 'saved prompt' },
    owningTurnId: null,
    writes: encoded,
    unsubmitted: true
  } as const
  await ledger.saveCommand(prompt)
  const ready = Promise.withResolvers<void>()
  const port = keeper.connect()
  const ack = vi.fn(port.ack)
  const session = host(keeper, {
    ledger,
    port: { ...port, ack },
    recoverPromptReceiptsOnly: true,
    onReady: ready.resolve
  })
  const settle = (turn: string) => {
    keeper.inbound(line({ type: 'start', turn }))
    keeper.inbound(line({ type: 'end', turn, settled: true }))
  }
  const floor = () => ack.mock.calls.at(-1)?.[1].opIdFloor ?? 0
  try {
    await ready.promise
    settle('first')
    settle('second')
    await vi.waitFor(() => expect(floor()).toBeGreaterThan(0), {
      timeout: 2_000
    })
    const previous = floor()
    settle('third')
    await vi.waitFor(() => expect(floor()).toBeGreaterThan(previous))
    expect(await ledger.getCommand(prompt.id)).toMatchObject({
      id: prompt.id,
      command: prompt.command,
      unsubmitted: true,
      result: { delivery: 'not-written' }
    })
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([])
  } finally {
    await session.stop()
  }
})

test('Stop during submission keeps an explicit prompt retry unwritten and retryable', async () => {
  const keeper = new FakeKeeper()
  const ledger = new MemorySessionLedger()
  const id = 'stopped-retry'
  const command = { type: 'prompt', text: 'try again' } as const
  await ledger.saveCommand({
    id,
    command,
    owningTurnId: null,
    writes: encoded,
    unsubmitted: true
  })
  const marking = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const mark = ledger.markCommandSubmitted.bind(ledger)
  vi.spyOn(ledger, 'markCommandSubmitted').mockImplementationOnce(async id => {
    await mark(id)
    marking.resolve()
    await resume.promise
  })
  let held = true
  let stopped = false
  const session = host(keeper, { ledger, queueHeld: () => held })
  try {
    held = false
    const sent = session.commands.send(
      id,
      command,
      null,
      undefined,
      undefined,
      () => stopped
    )
    await marking.promise
    held = true
    stopped = true
    resume.resolve()
    await expect(sent).resolves.toMatchObject({
      delivery: 'not-written',
      refused: { code: 'cancelled' }
    })
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([])
    expect((await ledger.getCommand(id))?.result).toEqual({
      delivery: 'not-written'
    })
    held = false
    await session.commands.send(
      id,
      command,
      null,
      undefined,
      undefined,
      () => false
    )
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([
      { type: 'write', opId: opId.command(incarnation, id, 0) }
    ])
  } finally {
    resume.resolve()
    await session.stop()
  }
})

test.each([
  'prompt',
  'steer',
  'interrupt'
] as const)('a saved %s cannot reach a later turn', async type => {
  const keeper = new FakeKeeper()
  keeper.inbound(turnStart + turnEnd + line({ type: 'start', turn: 'later' }))
  const ledger = new MemorySessionLedger()
  const command = type === 'interrupt' ? { type } : { type, text: 'text' }
  await ledger.saveCommand({
    id: 'saved',
    command,
    owningTurnId: 'turn',
    writes: encoded
  })
  const session = host(keeper, { ledger })
  try {
    await vi.waitFor(async () =>
      expect(await ledger.getCommand('saved')).toMatchObject({
        owningTurnId: 'turn',
        result: { delivery: 'not-written', refused: { code: 'turn-ended' } }
      })
    )
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([])
  } finally {
    await session.stop()
  }
})

test.each([
  false,
  true
])('a saved new-turn prompt waits for idle and any queue hold (held: %s)', async held => {
  const keeper = new FakeKeeper()
  keeper.inbound(turnStart)
  const ledger = new MemorySessionLedger()
  await ledger.saveCommand({
    id: 'saved',
    command: { type: 'prompt', text: 'Next turn' },
    owningTurnId: null,
    writes: encoded
  })
  let queueHeld = held
  const ready = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<void>()
  const session = host(keeper, {
    ledger,
    queueHeld: () => queueHeld,
    effects: {
      commit: async batch => {
        ready.resolve()
        if (batch.activeTurnId === null) settled.resolve()
      }
    }
  })
  const writes = () => keeper.calls.filter(call => call.type === 'write')
  try {
    await ready.promise
    expect(writes()).toEqual([])
    keeper.inbound(turnEnd)
    if (held) {
      await settled.promise
      expect(writes()).toEqual([])
      expect((await ledger.getCommand('saved'))?.result).toBeUndefined()
      queueHeld = false
      session.commands.notify()
    }
    await vi.waitFor(() =>
      expect(writes()).toEqual([
        { type: 'write', opId: opId.command(incarnation, 'saved', 0) }
      ])
    )
  } finally {
    await session.stop()
  }
})

test.each([
  'queued',
  'written',
  'not-written',
  'partial'
] as const)('submit reports a %s delivery', async delivery => {
  const keeper = new FakeKeeper()
  const port = keeper.connect()
  let first = true
  const session = host(keeper, {
    port: {
      ...port,
      write: async (lease, input) => {
        const receipt = await port.write(lease, input)
        if (delivery === 'queued' || !first) return receipt
        first = false
        return keeper.completeNext(delivery)
      }
    }
  })
  try {
    await expect(
      session.commands.send('prompt', { type: 'prompt', text: 'hello' })
    ).resolves.toEqual({ delivery })
  } finally {
    await session.stop()
  }
})

test('a batch carries pending handoff on its only write and settles a later partial receipt', async () => {
  const keeper = new FakeKeeper()
  const encode = vi.fn(() => encoded)
  const session = host(keeper, {
    handoff: () => 'Prior conversation',
    agent: { ...fakeProvider().agent, driver: { encode } }
  })
  try {
    const messages = [
      { messageId: 'one', text: ' first ' },
      { messageId: 'two', text: 'second' }
    ] satisfies import('../../providers/contract.js').PromptBatch
    await expect(
      session.commands.send('batch', { type: 'prompt-batch', messages })
    ).resolves.toEqual({ delivery: 'queued' })
    expect(encode).toHaveBeenCalledWith(
      expect.anything(),
      {
        type: 'prompt-batch',
        messages: [
          { messageId: 'one', text: 'Prior conversation\n\n first ' },
          { messageId: 'two', text: 'second' }
        ]
      },
      'batch'
    )
    expect(await session.ledger.getCommand('batch')).toMatchObject({
      carriesHandoff: true
    })
    keeper.completeNext('partial')
    await vi.waitFor(() =>
      expect(session.effects.commandUpdated).toHaveBeenCalledWith('batch', {
        delivery: 'partial'
      })
    )
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([
      { type: 'write', opId: opId.command(incarnation, 'batch', 0) }
    ])
  } finally {
    await session.stop()
  }
})

test.each([
  false,
  true
])('a recovered submitted batch distinguishes absence of a Keeper write (recorded: %s)', async recorded => {
  const keeper = new FakeKeeper()
  const ledger = new MemorySessionLedger()
  const id = 'batch'
  const operation = opId.command(incarnation, id, 0)
  await ledger.saveCommand({
    id,
    command: {
      type: 'prompt-batch',
      messages: [
        { messageId: 'one', text: 'one' },
        { messageId: 'two', text: 'two' }
      ]
    },
    owningTurnId: null,
    writes: encoded,
    unsubmitted: true
  })
  await ledger.markCommandSubmitted(id)
  if (recorded) {
    const port = keeper.connect()
    const lease = await port.acquire(1, (await port.identify()).protocolVersion)
    await port.write(lease, {
      connection: stdio,
      opId: operation,
      bytes: Buffer.from('command')
    })
    keeper.completeNext('partial')
    await port.release(lease)
  }
  const session = host(keeper, { ledger, epoch: 2 })
  try {
    await vi.waitFor(async () =>
      expect(await ledger.getCommand(id)).toMatchObject({
        result: { delivery: recorded ? 'partial' : 'not-written' }
      })
    )
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual(
      recorded ? [{ type: 'write', opId: operation }] : []
    )
  } finally {
    await session.stop()
  }
})

test('a written first action prevents retrying a partly delivered command', async () => {
  const keeper = new FakeKeeper()
  const port = keeper.connect()
  let writes = 0
  const session = host(keeper, {
    actions: [
      ...encoded,
      { connection: stdio, bytes: Buffer.from('second action') }
    ],
    port: {
      ...port,
      async write(lease, input) {
        await port.write(lease, input)
        return keeper.completeNext(writes++ === 0 ? 'written' : 'not-written')
      }
    }
  })
  try {
    const command = { type: 'prompt', text: 'hello' } as const
    await expect(session.commands.send('prompt', command)).resolves.toEqual({
      delivery: 'partial'
    })
    await expect(session.commands.send('prompt', command)).resolves.toEqual({
      delivery: 'partial'
    })
    expect(writes).toBe(2)
  } finally {
    await session.stop()
  }
})

const callbackId = requestId({
  incarnation,
  connection: stdio,
  vendorRequestId: 'callback',
  firstSeen: {
    incarnation,
    connection: stdio,
    dir: 'in',
    seq: 1,
    byteOffset: 0
  }
})

test('an admitted but unanswered tool is never executed on attach', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(turnStart)
  keeper.inbound(tool)
  const ledger = new MemorySessionLedger()
  await ledger.admitTool({
    request: callbackId,
    state: 'admitted',
    what: {
      kind: 'tool-call',
      origin: { turnId: 'turn', helperId: null, caller: null },
      callId: 'callback',
      tool: 'test',
      schemaVersion: 1,
      input: null
    }
  })
  const recoverTool = vi.fn()
  const session = host(keeper, { ledger, effects: { recoverTool } })
  try {
    await vi.waitFor(() => expect(recoverTool).toHaveBeenCalledOnce())
    expect(session.effects.openRequest).not.toHaveBeenCalled()
    expect(await ledger.readTool(callbackId)).toMatchObject({
      state: 'unknown'
    })
  } finally {
    await session.stop()
  }
})

test('watch EOF marks pending sends and commands unknown', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(line({ type: 'send', id: 'setup' }))
  const session = host(keeper)
  await session.commands.submit('prompt', { type: 'prompt', text: 'test' })
  keeper.closeWatch()
  await expect(session.result).resolves.toMatchObject({
    failed: { code: 'watch-closed' }
  })
  expect(session.effects.unknownWrite).toHaveBeenCalledWith(
    opId.send(incarnation, 'setup')
  )
  expect(session.effects.unknownWrite).toHaveBeenCalledWith(
    opId.command(incarnation, 'prompt', 0)
  )
  expect(await session.ledger.getCommand('prompt')).toMatchObject({
    result: { delivery: 'unknown' }
  })
})

test('a recovered interrupt is written before that turn can dispatch tools', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(turnStart)
  keeper.inbound(tool)
  const ledger = new MemorySessionLedger()
  await ledger.saveCommand({
    id: 'stop',
    command: { type: 'interrupt' },
    owningTurnId: 'turn',
    writes: encoded
  })
  const session = host(keeper, { ledger })
  try {
    await vi.waitFor(() =>
      expect(session.effects.commandUpdated).toHaveBeenCalledWith('stop', {
        delivery: 'queued'
      })
    )
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([
      { type: 'write', opId: opId.command(incarnation, 'stop', 0) }
    ])
    keeper.completeNext('written')
    keeper.inbound(turnEnd)
    await vi.waitFor(() =>
      expect(session.effects.commandUpdated).toHaveBeenCalledWith('stop', {
        delivery: 'written'
      })
    )
    expect(session.effects.openRequest).not.toHaveBeenCalled()
    expect(await ledger.readTool(callbackId)).toBeNull()
  } finally {
    await session.stop()
  }
})

test('a lost command write receipt surfaces unknown without a second write', async () => {
  const keeper = new FakeKeeper()
  const port = keeper.connect()
  const session = host(keeper, {
    port: {
      ...port,
      write: async (lease, input) => {
        await port.write(lease, input)
        throw new Error('Disconnected before receipt')
      }
    }
  })
  try {
    await expect(
      session.commands.send('prompt', { type: 'prompt', text: 'test' })
    ).resolves.toEqual({ delivery: 'unknown' })
    await expect(
      session.commands.send('prompt', { type: 'prompt', text: 'test' })
    ).resolves.toEqual({ delivery: 'unknown' })
    expect(keeper.calls.filter(call => call.type === 'write')).toHaveLength(1)
  } finally {
    await session.stop()
  }
})

test('an intermediate command note is durable, delivered without vendor bytes and replayed once', async () => {
  const keeper = new FakeKeeper()
  keeper.inbound(turnStart)
  const ledger = new MemorySessionLedger()
  const before = host(keeper, {
    ledger,
    actions: [
      {
        note: { type: 'approval', id: 17, subject: { title: 'Next question' } }
      }
    ]
  })
  try {
    await expect(
      before.commands.send('intermediate', { type: 'prompt', text: 'answer' })
    ).resolves.toMatchObject({ delivery: 'written' })
    await vi.waitFor(() =>
      expect(before.effects.openRequest).toHaveBeenCalledTimes(1)
    )
  } finally {
    await before.stop()
  }
  const next = host(keeper, { ledger, epoch: 2 })
  try {
    await vi.waitFor(() =>
      expect(next.effects.openRequest).toHaveBeenCalledTimes(1)
    )
    const id = opId.note(
      incarnation,
      'command',
      JSON.stringify(['intermediate', 0])
    )
    expect(
      keeper.record.filter(entry => entry.kind === 'note' && entry.opId === id)
    ).toHaveLength(1)
    expect(keeper.calls.filter(call => call.type === 'write')).toEqual([])
  } finally {
    await next.stop()
  }
})

test('a write Keeper refuses outright is folded as a note naming the command', async () => {
  const keeper = new FakeKeeper()
  const session = host(keeper, {
    actions: [
      { note: { type: 'pending' } },
      { connection: 'gone' as typeof stdio, bytes: Buffer.from('command') }
    ]
  })
  try {
    await expect(
      session.commands.send('refused', { type: 'compact' })
    ).resolves.toMatchObject({ refused: { code: 'connection-closed' } })
    const notes = keeper.record.flatMap(entry =>
      entry.kind === 'note'
        ? [JSON.parse(Buffer.from(entry.bytes).toString())]
        : []
    )
    expect(notes).toMatchObject([
      { type: 'command-note', commandId: 'refused' },
      {
        type: 'command-write-refused',
        commandId: 'refused',
        action: 1,
        code: 'no-such-connection'
      }
    ])
  } finally {
    await session.stop()
  }
})

test('a repeated compact command id is not encoded again, so a driver that now refuses a second compact cannot refuse the repeat', async () => {
  const keeper = new FakeKeeper()
  const encode = vi
    .fn()
    .mockReturnValueOnce(encoded)
    .mockReturnValue({ refused: { code: 'turn-running', message: 'pending' } })
  const session = host(keeper, {
    agent: { ...fakeProvider().agent, driver: { encode } }
  })
  try {
    const first = await session.commands.send('compact-1', { type: 'compact' })
    expect(first.refused).toBeUndefined()
    expect(
      await session.commands.send('compact-1', { type: 'compact' })
    ).toEqual(first)
    expect(encode).toHaveBeenCalledTimes(1)
  } finally {
    await session.stop()
  }
})
