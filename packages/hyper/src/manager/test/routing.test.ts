import { setImmediate } from 'node:timers'
import { expect, test, vi } from 'vitest'
import { planRestore } from '../../conversation/restore.js'
import { resolvePivotIndexInSteps } from '../../conversation/slice.js'
import { TurnIndex } from '../../conversation/turn-index.js'
import { finishWork } from '../../conversation/work.js'
import { eventId, makeEntry } from '../../events/projection.js'
import type { LogEntry } from '../../events/schema.js'
import { ephemeralConversationLost } from '../../host/agent/missing-resume.js'
import type { AgentResult } from '../../host/failed.js'
import type { createKeeperHost } from '../../host/host.js'
import type { CommandEntry, CommandResult } from '../../host/ledger.js'
import {
  applyQueueEntry,
  emptyMessageQueue,
  initialObservedQueue,
  observeQueueEntry
} from '../../host/message-queue.js'
import type { RequestId } from '../../keeper/record.js'
import type { QueuedPromptFormat } from '../../providers/contract.js'
import {
  FakeKeeper,
  incarnation,
  sessionId,
  stdio
} from '../../test/fake-keeper.js'
import { createRouting } from '../routing.js'

type Host = ReturnType<typeof createKeeperHost>
type HostSend = Parameters<Host['send']>[0]
const setup = (
  openQuestion = false,
  deliver?: (input: HostSend) => Promise<CommandResult | undefined>,
  entries: LogEntry[] = [],
  results = new Map<string, CommandResult>(),
  receipts = new Map<string, CommandEntry>(),
  pendingSteer?: Promise<CommandResult>,
  /** How long each release takes, so two sends can overlap it. */
  releasing?: () => Promise<void>,
  recovery?: {
    ensure: () => ReturnType<Host['ensureAgent']>
    deferred?: (id: string) => CommandResult | undefined
  }
) => {
  const routes: string[] = []
  const batchTurns = new Map<string, string>()
  let format: QueuedPromptFormat | undefined
  let phase: 'open' | 'closed' | 'releasing' = 'open'
  let activeTurnId: string | null = 'turn'
  let historyRevision = 0
  let agentGone = recovery !== undefined
  let held = false
  let delivery: 'confirmed' | 'handed-over' = 'confirmed'
  const host = {
    async waitForPendingPrompt() {},
    batchResult: async (_session: string, id: string) =>
      receipts.get(id)?.result,
    batchTurn: (_session: string, id: string) => batchTurns.get(id),
    promptDelivery: () =>
      delivery === 'confirmed'
        ? { state: 'confirmed' as const, evidence: {} }
        : { state: 'handed-over' as const },
    async promptReceipt(_session: string, _id: string, receipt: CommandResult) {
      return { ...receipt, turnId: 'old-turn' }
    },
    async steerHandover(_session: string, id: string, wait = false) {
      const result =
        wait && pendingSteer !== undefined
          ? await pendingSteer
          : results.get(id)
      if (result?.delivery === 'unknown')
        return { outcome: 'unknown', gone: true }
      return {
        outcome:
          result?.steer === 'accepted'
            ? 'delivered'
            : result
              ? 'missed'
              : 'pending',
        gone: false
      }
    },
    queueHeld: () => held,
    savedPrompt: (_session: string, id: string) => {
      const entry = receipts.get(id)
      return entry?.command.type === 'prompt' ? entry : undefined
    },
    readCommand: async (_session: string, id: string) => ({
      entry: receipts.get(id) ?? null,
      deferred: recovery?.deferred?.(id)
    }),
    async ensureAgent() {
      const ready = await recovery?.ensure()
      if (ready !== undefined && 'ok' in ready) agentGone = false
      return ready
    },
    wasNotSubmitted: async (_session: string, id: string) =>
      receipts.get(id)?.unsubmitted === true ||
      receipts.get(id)?.result?.delivery === 'not-written' ||
      (receipts.size > 0 && !receipts.has(id)),
    recheckWaits: () => undefined,
    holdQueue: () => {
      held = true
    },
    releaseHeldQueue: () => {
      held = false
      return releasing?.()
    },
    releaseQueue: async () => {
      held = false
    },
    sessionSnapshot: () => {
      const observedQueue = initialObservedQueue()
      for (const entry of entries) observeQueueEntry(observedQueue, entry)
      return {
        activeTurnId,
        agentGone,
        savedSeq: historyRevision,
        expected: { historyRevision },
        summary: { observedQueue }
      }
    },
    questionConfirmsAnswers: () => false,
    async send(
      input: Parameters<ReturnType<typeof createKeeperHost>['send']>[0]
    ) {
      routes.push(input.command.type)
      const result = deliver === undefined ? undefined : await deliver(input)
      if (input.command.type === 'steer')
        results.set(
          input.id,
          result ?? { delivery: 'written', steer: 'accepted' }
        )
      if (input.command.type === 'prompt' && result === undefined)
        receipts.set(input.id, {
          id: input.id,
          command: input.command,
          owningTurnId: null,
          writes: [],
          result: { delivery: 'written' }
        })
      if (result !== undefined) return result
      if (input.command.type === 'steer')
        return { delivery: 'written', steer: 'accepted' }
      if (input.command.type === 'reply')
        expect(input.command.reply).toEqual({
          answers: { '1': { text: 'yes' } },
          text: 'yes'
        })
      return { delivery: 'written' }
    }
  }
  const routing = createRouting({
    imageSteer: () => false,
    queuedPromptFormat: () => format,
    startsCommand: (_sessionId, text) => text.startsWith('/'),
    host: host as unknown as ReturnType<typeof createKeeperHost>,
    commandLog: (_sessionId, id) =>
      entries.filter(
        entry =>
          (entry.type === 'command' && entry.commandId === id) ||
          (entry.type === 'message.queued' && entry.messageId === id)
      ),
    hasHistoryEvent: (_sessionId, id) => entries.some(entry => entry.id === id),
    // The real log keeps one entry per event id: see appendHistory.
    append: (id, entry) => {
      const saved = entries.find(item => item.id === entry.id)
      if (saved !== undefined) {
        // As the real store: the same operation id with other input is refused.
        if (JSON.stringify(saved) !== JSON.stringify(entry))
          throw new Error('History operation ID already has different input.')
        return
      }
      entries.push(entry)
      routing.observe(id, [entry])
    },
    appendBatch: (session, _operationId, batch) => {
      entries.push(...batch)
      routing.observe(session, batch)
    },
    view: vi.fn(async () => ({
      activeTurnId,
      state: activeTurnId === null ? ('idle' as const) : ('working' as const),
      pendingQuestionId: openQuestion ? 'request' : null,
      openApprovalIds: []
    })),
    phase: () => phase,
    question: () => (openQuestion ? ('request' as RequestId) : undefined),
    ask: () =>
      openQuestion
        ? {
            request: 'request' as RequestId,
            questionId: 'request',
            questions: [
              {
                id: '1',
                text: 'Which?',
                options: [],
                multiSelect: false,
                allowsText: true
              }
            ]
          }
        : undefined
  })
  routing.observe('s', entries, true)
  return {
    routing,
    batchTurns,
    enableBatch(value: QueuedPromptFormat) {
      format = value
    },
    routes,
    entries,
    /** Prompts are written, with no proof yet that their turn began. */
    handOverOnly() {
      delivery = 'handed-over'
    },
    quit(next: 'open' | 'closed' | 'releasing' = 'closed') {
      phase = next
    },
    startTurn() {
      activeTurnId = 'active'
    },
    endTurn() {
      activeTurnId = null
      historyRevision++
      routing.wake('s')
    },
    advanceHistory() {
      historyRevision++
      routing.wake('s')
    },
    askQuestion() {
      openQuestion = true
      routing.wake('s')
    },
    resolveQuestion() {
      openQuestion = false
      routing.wake('s')
    }
  }
}

const agentMessage = (id: string) => ({
  sessionId: 's',
  commandId: id,
  text: id,
  queue: true
})
const outcomes = (entries: readonly LogEntry[], id: string) =>
  entries.flatMap(entry =>
    entry.type === 'message.resolved' && entry.messageId === id
      ? [entry.outcome]
      : []
  )

const lostEphemeral = {
  code: ephemeralConversationLost,
  kind: 'conversation-missing',
  message: 'The ephemeral conversation ended with its agent.',
  provider: 'codex'
} as const

const expectLostQueue = (entries: LogEntry[]) => {
  expect(entries.filter(entry => entry.type === 'message.resolved')).toEqual(
    ['first', 'second'].map(messageId =>
      expect.objectContaining({
        messageId,
        outcome: 'failed',
        reason: lostEphemeral.message,
        failure: expect.objectContaining({
          provider: 'codex',
          kind: 'conversation-missing',
          message: lostEphemeral.message
        })
      })
    )
  )
  expect(entries.reduce(applyQueueEntry, emptyMessageQueue)).toMatchObject({
    queued: [],
    parked: false,
    stopped: false
  })
}

test('a lost ephemeral agent fails every waiting send during admission', async () => {
  const ready = Promise.withResolvers<AgentResult>()
  const ensure = vi.fn(() => ready.promise)
  const { routing, entries, routes } = setup(
    false,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    { ensure }
  )
  await expect(routing.send(agentMessage('first'))).resolves.toBe('queued')
  await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce())
  await expect(routing.send(agentMessage('second'))).resolves.toBe('queued')
  ready.resolve({ refused: lostEphemeral })
  await vi.waitFor(() => expectLostQueue(entries))
  expect(routes).toEqual([])
  expect(ensure).toHaveBeenCalledOnce()
})

test.each([
  false,
  true
])('a lost ephemeral agent fails every waiting send during dispatch (batch: %s)', async batch => {
  // The agent appears live during admission. The host's second agent
  // check, after handover, refuses the command before writing it.
  const { routing, entries, routes, enableBatch, endTurn } = setup(
    false,
    async () => ({ delivery: 'not-written', refused: lostEphemeral })
  )
  if (batch) enableBatch('content-blocks')
  for (const id of ['first', 'second'])
    await expect(routing.send(agentMessage(id))).resolves.toBe('queued')
  endTurn()
  await vi.waitFor(() => expectLostQueue(entries))
  expect(routes).toEqual([batch ? 'prompt-batch' : 'prompt'])
})

test('a rejected recovery settles the accepted send once', async () => {
  const ensure = vi.fn(async () => {
    throw new Error('cannot attach fixture')
  })
  const { routing, entries, routes } = setup(
    false,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    { ensure }
  )
  await expect(
    routing.send({ ...agentMessage('recovery-failed'), queue: false })
  ).resolves.toBe('queued')
  await vi.waitFor(() =>
    expect(outcomes(entries, 'recovery-failed')).toEqual(['failed'])
  )
  expect(entries).toContainEqual(
    expect.objectContaining({
      type: 'message.resolved',
      messageId: 'recovery-failed',
      failure: expect.objectContaining({
        kind: 'provider-unavailable',
        message: expect.stringContaining('cannot attach fixture')
      })
    })
  )
  expect(ensure).toHaveBeenCalledTimes(1)
  expect(routes).toEqual([])
})

test.each([
  'unsubmitted',
  'not-written'
] as const)('Stop during lookup holds a recovered %s send until release', async status => {
  const id = 'recover-held'
  const receipts = new Map<string, CommandEntry>([
    [
      id,
      {
        id,
        command: { type: 'prompt', text: id },
        owningTurnId: null,
        writes: [],
        ...(status === 'unsubmitted'
          ? { unsubmitted: true }
          : { result: { delivery: 'not-written' } })
      }
    ]
  ])
  let stopOnLookup = true
  const state = setup(
    false,
    undefined,
    [],
    undefined,
    receipts,
    undefined,
    undefined,
    {
      ensure: async () => ({ ok: true }),
      deferred: commandId => {
        if (commandId === id && stopOnLookup) {
          stopOnLookup = false
          state.routing.cancelWaitingSends('s')
          state.routing.hold('s', 'stop')
        }
        return undefined
      }
    }
  )
  state.endTurn()
  state.handOverOnly()
  await expect(
    state.routing.send({ ...agentMessage(id), queue: false })
  ).resolves.toBe('queued')
  await vi.waitFor(() =>
    expect(state.entries).toContainEqual(
      expect.objectContaining({
        type: 'message.handover',
        messageId: id,
        state: 'missed'
      })
    )
  )
  expect(state.routes).toEqual([])
  expect(outcomes(state.entries, id)).toEqual([])
  await state.routing.releaseQueue({ sessionId: 's', commandId: 'release' })
  await vi.waitFor(() =>
    expect(outcomes(state.entries, id)).toEqual(['delivered'])
  )
  expect(state.routes).toEqual(['prompt'])
})

test('a recovered send queued for the next host settles from its eventual receipt', async () => {
  let receipt: CommandResult | undefined
  let releaseOnLookup = true
  const state = setup(
    false,
    async input => {
      expect(input.command.type).toBe('prompt')
      receipt = { delivery: 'queued' }
      return receipt
    },
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    {
      ensure: async () => ({ ok: true }),
      deferred: id => {
        if (id === 'recover' && releaseOnLookup) {
          releaseOnLookup = false
          state.quit('releasing')
        }
        return receipt
      }
    }
  )
  state.endTurn()
  state.handOverOnly()
  await expect(
    state.routing.send({ ...agentMessage('recover'), queue: false })
  ).resolves.toBe('queued')
  await vi.waitFor(() => expect(state.routes).toEqual(['prompt']))
  expect(outcomes(state.entries, 'recover')).toEqual([])
  state.quit('open')
  state.routing.parkAtOpen('s')
  await state.routing.reopen('s')
  expect(outcomes(state.entries, 'recover')).toEqual([])
  receipt = { delivery: 'written' }
  state.advanceHistory()
  await vi.waitFor(() =>
    expect(outcomes(state.entries, 'recover')).toEqual(['delivered'])
  )
  expect(state.routes).toEqual(['prompt'])
})

test('settled direct sends release their intent metadata and queued sends keep it until resolution', () => {
  const event = (fields: object) => makeEntry('s', fields)
  const intent = (commandId: string) =>
    event({
      type: 'command',
      command: 'send',
      state: 'intent',
      commandId,
      text: 'send',
      queue: false
    })
  let queue = applyQueueEntry(emptyMessageQueue, intent('direct'))
  queue = applyQueueEntry(
    queue,
    event({
      type: 'command',
      command: 'send',
      state: 'settled',
      commandId: 'direct',
      result: 'started'
    })
  )
  expect(queue.intentStops).toEqual({})
  queue = applyQueueEntry(queue, intent('queued'))
  queue = applyQueueEntry(
    queue,
    event({
      type: 'message.queued',
      messageId: 'queued',
      text: 'send',
      actNow: true
    })
  )
  queue = applyQueueEntry(
    queue,
    event({
      type: 'command',
      command: 'send',
      state: 'settled',
      commandId: 'queued',
      result: 'queued'
    })
  )
  expect(queue.intentStops).toEqual({ queued: 0 })
  queue = applyQueueEntry(
    queue,
    event({
      type: 'message.resolved',
      messageId: 'queued',
      outcome: 'delivered'
    })
  )
  expect(queue.intentStops).toEqual({})
})

test('detach distinguishes an earlier waiting send from a send made during release', async () => {
  const { routing, routes, quit } = setup()
  const unblock = Promise.withResolvers<void>()
  const held = routing.serializeSession('s', () => unblock.promise)
  const pending = expect(
    routing.send({ ...agentMessage('prior'), queue: false })
  ).rejects.toMatchObject({ kind: 'hyper-unavailable' })
  quit('releasing')
  unblock.resolve()
  await held
  await pending
  expect(routes).toEqual([])
  await expect(
    routing.send({ ...agentMessage('during-release'), queue: false })
  ).resolves.toBe('queued')
  expect(routes).toEqual(['prompt'])
})

test('3.2 A default send during a running turn is queued, does not steer, and starts after the turn ends', async () => {
  // The harness accepts steers, so a steer would show in `routes`.
  const { routing, entries, routes, endTurn } = setup()
  await expect(
    routing.send({ sessionId: 's', commandId: 'report', text: 'report' })
  ).resolves.toBe('queued')
  expect(entries).toContainEqual(
    expect.objectContaining({ type: 'message.queued', messageId: 'report' })
  )
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(routes).toEqual([])
  expect(outcomes(entries, 'report')).toEqual([])
  endTurn()
  await vi.waitFor(() =>
    expect(outcomes(entries, 'report')).toEqual(['delivered'])
  )
  expect(routes).toEqual(['prompt'])
})

test('3.3 After Stop holds the queue, a queued send starts a turn without releaseQueue', async () => {
  const { routing, entries, routes, endTurn } = setup()
  endTurn()
  routing.hold('s', 'stop')
  expect(entries.map(entry => entry.type)).toEqual(['message.held'])
  await expect(
    routing.send({ sessionId: 's', commandId: 'after-stop', text: 'go on' })
  ).resolves.toBe('queued')
  await vi.waitFor(() =>
    expect(outcomes(entries, 'after-stop')).toEqual(['delivered'])
  )
  expect(routes).toEqual(['prompt'])
  const types = entries.map(entry => entry.type)
  expect(types.indexOf('message.held')).toBeLessThan(
    types.indexOf('message.released')
  )
  expect(types.indexOf('message.released')).toBeLessThan(
    types.indexOf('message.queued')
  )
})

test("3.5 A message's metadata is kept as given in the queue and the log", async () => {
  const { routing, entries, endTurn } = setup()
  const metadata = { sender: { kind: 'agent', id: 'other' }, continued: true }
  await routing.send({
    sessionId: 's',
    commandId: 'tagged',
    text: 'report',
    metadata
  })
  expect(entries).toContainEqual(
    expect.objectContaining({
      type: 'message.queued',
      messageId: 'tagged',
      metadata
    })
  )
  expect(entries).toContainEqual(
    expect.objectContaining({
      type: 'command',
      state: 'intent',
      commandId: 'tagged',
      metadata,
      queue: true
    })
  )
  endTurn()
})

test('3.12 A start whose reply could not be read survives reopening as unknown', async () => {
  const { routing, entries, routes, endTurn } = setup()
  endTurn()
  entries.push(
    makeEntry('s', {
      type: 'message.queued',
      messageId: 'report',
      ...{
        text: 'report',
        from: { kind: 'agent', id: 'other' }
      }
    }),
    makeEntry('s', {
      type: 'message.handover',
      messageId: 'report',
      state: 'handed-over'
    }),
    makeEntry('s', {
      type: 'message.user',
      messageId: 'report',
      text: 'report',
      steer: false
    })
  )
  routing.observe('s', entries, true)
  routing.parkAtOpen('s')
  await routing.reopen('s')
  await routing.send({
    queue: false,
    sessionId: 's',
    commandId: 'continue',
    text: 'continue'
  })
  expect(outcomes(entries, 'report')).toEqual(['unknown'])
  expect(routes).toEqual(['prompt'])
})

test('3.1 Send results a consumer can get', async () => {
  const actNow = {
    sessionId: 's',
    text: 'yes',
    commandId: 'act-now',
    queue: false
  }
  await expect(setup(true).routing.send(actNow)).resolves.toBe('answered')
  await expect(setup().routing.send(agentMessage('report'))).resolves.toBe(
    'queued'
  )
  await expect(setup().routing.send(actNow)).resolves.toBe('steered')
  const idle = setup()
  idle.endTurn()
  await expect(idle.routing.send(actNow)).resolves.toBe('started')
  const working = setup(false, async ({ command }) =>
    command.type === 'steer'
      ? { delivery: 'written', steer: 'accepted' }
      : undefined
  )
  await expect(working.routing.send(actNow)).resolves.toBe('steered')
})

test('a turn ending before the steer write starts the act-now message once', async () => {
  const { routing, routes, endTurn } = setup(false, async ({ command }) => {
    if (command.type !== 'steer') return undefined
    endTurn()
    return {
      delivery: 'not-written',
      refused: { code: 'turn-ended', message: 'The command’s turn has ended.' }
    }
  })
  const input = {
    sessionId: 's',
    commandId: 'once',
    text: 'next',
    queue: false
  }
  await expect(routing.send(input)).resolves.toBe('started')
  await expect(routing.send(input)).resolves.toBe('started')
  expect(routes).toEqual(['steer', 'prompt'])
})

test.each([
  {
    initial: {
      type: 'reply',
      request: 'request' as RequestId,
      reply: { answers: { '1': { text: 'yes' } }, text: 'yes' }
    },
    expected: 'answered'
  },
  { initial: { type: 'prompt', text: 'yes' }, expected: 'started' }
] as const)('a retry uses its saved $initial.type receipt after routing changes', async ({
  initial,
  expected
}) => {
  const messages = [
    makeEntry('s', {
      type: 'command',
      command: 'send',
      state: 'intent',
      commandId: 'retry',
      text: 'yes',
      queue: false
    })
  ]
  const receipts = new Map<string, CommandEntry>([
    [
      'retry',
      {
        id: 'retry',
        command: initial,
        writes: [],
        owningTurnId: 'old-turn',
        result: { delivery: 'written' }
      }
    ]
  ])
  const reopened = setup(
    initial.type === 'prompt',
    undefined,
    messages,
    new Map(),
    receipts
  )
  await expect(
    reopened.routing.send({
      queue: false,
      sessionId: 's',
      commandId: 'retry',
      text: 'yes'
    })
  ).resolves.toBe(expected)
  expect(reopened.routes).toEqual([])
})

test('a missed steer waits for the running turn before sending one follow-up', async () => {
  let ended = false
  const { routing, routes, endTurn } = setup(false, async ({ command }) => {
    if (command.type === 'steer')
      return { delivery: 'written', steer: 'missed' }
    if (!ended)
      return {
        delivery: 'not-written',
        refused: { code: 'turn-running', message: 'A turn is already running.' }
      }
    return { delivery: 'written' }
  })
  const result = routing.send({
    queue: false,
    sessionId: 's',
    commandId: 'follow-up',
    text: 'next'
  })
  void result.catch(() => undefined)
  await vi.waitFor(() => expect(routes[0]).toBe('steer'))
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(routes).toEqual(['steer'])
  ended = true
  endTurn()
  await expect(result).resolves.toBe('started')
  expect(routes).toEqual(['steer', 'prompt'])
})

test('a refusing queue yields and retries only after backoff or a harness fold', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const fixture = setup(false, async () => {
    // Stop an unbounded retry implementation so a regression fails promptly.
    if (fixture.routes.length >= 8) fixture.quit()
    return {
      delivery: 'not-written',
      refused: { code: 'turn-running', message: 'The harness is busy.' }
    }
  })
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  try {
    fixture.endTurn()
    await fixture.routing.send(agentMessage('blocked'))
    expect(fixture.routes).toHaveLength(0)
    await tick()
    expect(fixture.routes).toHaveLength(1)
    expect(fixture.entries).toContainEqual(
      expect.objectContaining({
        type: 'message.handover',
        messageId: 'blocked',
        state: 'missed',
        refusalCode: 'turn-running'
      })
    )

    fixture.advanceHistory() // Keeper sequence advanced by a host write.
    await vi.advanceTimersByTimeAsync(999)
    await tick()
    expect(fixture.routes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await tick()
    expect(fixture.routes).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1999)
    await tick()
    expect(fixture.routes).toHaveLength(2)
    fixture.routing.foldAdvanced('s')
    await tick()
    expect(fixture.routes).toHaveLength(3)
  } finally {
    fixture.quit()
    fixture.routing.forget('s')
    vi.useRealTimers()
  }
})

test('closing a request wakes a question-open miss and releasing clears its timer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const fixture = setup(false, async () => ({
    delivery: 'not-written',
    refused: { code: 'question-open', message: 'A request is open.' }
  }))
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  try {
    fixture.endTurn()
    await fixture.routing.send(agentMessage('blocked'))
    await tick()
    expect(fixture.routes).toHaveLength(1)

    fixture.routing.requestClosed('s')
    await tick()
    expect(fixture.routes).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(1)

    fixture.quit('releasing')
    fixture.routing.clearQueueRetries()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    fixture.quit()
    fixture.routing.forget('s')
    vi.useRealTimers()
  }
})

test('reopening and releasing a saved miss still backs off', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const fixture = setup(false, undefined, [
    makeEntry('s', {
      type: 'message.queued',
      messageId: 'parked',
      text: 'wait'
    }),
    makeEntry('s', {
      type: 'message.handover',
      messageId: 'parked',
      state: 'missed'
    })
  ])
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  try {
    fixture.routing.parkAtOpen('s')
    await fixture.routing.reopen('s')
    fixture.endTurn()
    await fixture.routing.releaseQueue({ sessionId: 's', commandId: 'release' })
    await tick()
    expect(fixture.routes).toEqual([])
    await vi.advanceTimersByTimeAsync(1000)
    await tick()
    expect(fixture.routes).toEqual(['prompt'])
    expect(outcomes(fixture.entries, 'parked')).toEqual(['delivered'])
  } finally {
    fixture.quit()
    fixture.routing.forget('s')
    vi.useRealTimers()
  }
})

test('an unwritten message from a hidden host stays queued until it is visible', async () => {
  let hidden = true
  const { routing, entries, routes, endTurn } = setup(
    false,
    async ({ command }) => {
      if (command.type === 'prompt' && hidden)
        return {
          delivery: 'not-written',
          refused: {
            code: 'host-releasing',
            message: 'The host is not ready to send.'
          }
        }
      return undefined
    }
  )
  endTurn()
  await expect(routing.send(agentMessage('queued'))).resolves.toBe('queued')
  await vi.waitFor(() =>
    expect(
      entries.some(
        entry =>
          entry.type === 'message.handover' &&
          entry.messageId === 'queued' &&
          entry.state === 'missed'
      )
    ).toBe(true)
  )
  expect(outcomes(entries, 'queued')).toEqual([])
  hidden = false
  await expect(
    routing.releaseQueue({ sessionId: 's', commandId: 'release' })
  ).resolves.toBe('released')
  await vi.waitFor(
    () => expect(outcomes(entries, 'queued')).toEqual(['delivered']),
    { timeout: 2000 }
  )
  expect(routes).toEqual(['prompt', 'prompt'])
})

test.each([
  'unknown',
  'partial'
] as const)('queued %s plus a refusal is unknown and is not retried', async delivery => {
  const { routing, entries, routes, endTurn } = setup(false, async input =>
    input.command.type === 'prompt'
      ? { delivery, refused: { code: 'turn-running', message: 'ambiguous' } }
      : undefined
  )
  endTurn()
  await routing.send(agentMessage('ambiguous'))
  await vi.waitFor(() =>
    expect(outcomes(entries, 'ambiguous')).toEqual(['unknown'])
  )
  endTurn()
  await routing.send(agentMessage('ambiguous'))
  expect(routes.filter(route => route === 'prompt')).toHaveLength(1)
})

test.each([
  'unknown',
  'partial',
  'not-written'
] as const)('act-now delivery %s reports uncertainty only when justified', async delivery => {
  const { routing, endTurn } = setup(false, async input =>
    input.command.type === 'prompt'
      ? {
          delivery,
          refused: { code: 'provider-unavailable', message: 'outcome' }
        }
      : undefined
  )
  endTurn()
  const input = {
    sessionId: 's',
    commandId: 'one',
    text: 'one',
    queue: false
  }
  await expect(routing.send(input)).rejects.toMatchObject(
    delivery === 'not-written'
      ? { kind: 'provider-unavailable', delivery: undefined }
      : { kind: 'other', delivery: 'unknown' }
  )
})

test('3.7 A queued send kept across a host replacement stays parked until the consumer asks again with the same id', async () => {
  const { routing, entries, routes, endTurn } = setup()
  const send = { sessionId: 's', commandId: 'kept', text: 'later' }
  await expect(routing.send(send)).resolves.toBe('queued')
  // The host is replaced while the turn is live.
  routing.parkAtOpen('s')
  await routing.reopen('s')
  endTurn()
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(routes).toEqual([])
  expect(outcomes(entries, 'kept')).toEqual([])
  // The retry returns its accepted result, and lets the message go.
  await expect(routing.send(send)).resolves.toBe('queued')
  await vi.waitFor(() =>
    expect(outcomes(entries, 'kept')).toEqual(['delivered'])
  )
  expect(routes).toEqual(['prompt'])
  expect(
    entries.filter(entry => entry.type === 'message.released')
  ).toHaveLength(1)
  expect(entries.filter(entry => entry.type === 'message.queued')).toHaveLength(
    1
  )
  // A second retry changes nothing.
  await expect(routing.send(send)).resolves.toBe('queued')
  expect(
    entries.filter(entry => entry.type === 'message.released')
  ).toHaveLength(1)
})

test('3.7b A same-id retry does not lift a Stop that came after the send', async () => {
  const { routing, entries, routes } = setup()
  const send = { sessionId: 's', commandId: 'kept', text: 'later' }
  await expect(routing.send(send)).resolves.toBe('queued')
  routing.hold('s', 'stop')
  await expect(routing.send(send)).resolves.toBe('queued')
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(
    entries.filter(entry => entry.type === 'message.released')
  ).toHaveLength(0)
  expect(routes).toEqual([])
  expect(outcomes(entries, 'kept')).toEqual([])
})

// A crash after the message was queued and before the send settled.
const dropSettled = (entries: LogEntry[], id: string) => {
  const index = entries.findIndex(
    entry =>
      entry.type === 'command' &&
      entry.commandId === id &&
      entry.state === 'settled'
  )
  if (index >= 0) entries.splice(index, 1)
}

test('3.7c A queued send that never settled before a crash is released by its retry after reopen', async () => {
  const { routing, entries, routes, endTurn } = setup()
  const send = { sessionId: 's', commandId: 'kept', text: 'later' }
  await routing.send(send)
  dropSettled(entries, 'kept')
  routing.parkAtOpen('s')
  await routing.reopen('s')
  endTurn()
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(routes).toEqual([])
  await expect(routing.send(send)).resolves.toBe('queued')
  await vi.waitFor(() =>
    expect(outcomes(entries, 'kept')).toEqual(['delivered'])
  )
  expect(entries.filter(entry => entry.type === 'message.queued')).toHaveLength(
    1
  )
})

test('3.7d A retry after a crash does not lift a Stop that came after the send', async () => {
  const { routing, entries, routes } = setup()
  const send = { sessionId: 's', commandId: 'kept', text: 'later' }
  await routing.send(send)
  dropSettled(entries, 'kept')
  routing.parkAtOpen('s')
  await routing.reopen('s')
  routing.hold('s', 'stop')
  const released = entries.filter(
    entry => entry.type === 'message.released'
  ).length
  await routing.send(send)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(
    entries.filter(entry => entry.type === 'message.released')
  ).toHaveLength(released)
  expect(routes).toEqual([])
})

test('3.7e Retrying a delivered send does not release a park that holds another message', async () => {
  const { routing, entries, routes, endTurn } = setup()
  const first = { sessionId: 's', commandId: 'first', text: 'one' }
  await routing.send(first)
  endTurn()
  await vi.waitFor(() =>
    expect(outcomes(entries, 'first')).toEqual(['delivered'])
  )
  await routing.send({ sessionId: 's', commandId: 'second', text: 'two' })
  routing.parkAtOpen('s')
  await routing.reopen('s')
  const before = routes.length
  await expect(routing.send(first)).resolves.toBe('queued')
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(routes.length).toBe(before)
  expect(outcomes(entries, 'second')).toEqual([])
})

test('3.12 One send releases a Stop, and after a reopen its retry releases the park, as two releases', async () => {
  const { routing, entries, endTurn } = setup()
  routing.hold('s', 'stop')
  const send = { sessionId: 's', commandId: 'kept', text: 'later' }
  await expect(routing.send(send)).resolves.toBe('queued')
  routing.parkAtOpen('s')
  await routing.reopen('s')
  await expect(routing.send(send)).resolves.toBe('queued')
  const released = entries.filter(entry => entry.type === 'message.released')
  expect(released).toHaveLength(2)
  expect(new Set(released.map(entry => entry.id)).size).toBe(2)
  endTurn()
  await vi.waitFor(() =>
    expect(outcomes(entries, 'kept')).toEqual(['delivered'])
  )
})

test('3.13 Two overlapping same-id sends under a Stop return the same result, queue once and release once', async () => {
  const delays = [5, 25]
  const { routing, entries } = setup(
    false,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    () => new Promise(resolve => setTimeout(resolve, delays.shift() ?? 0))
  )
  routing.hold('s', 'stop')
  const send = { sessionId: 's', commandId: 'twice', text: 'once' }
  await expect(
    Promise.all([routing.send(send), routing.send(send)])
  ).resolves.toEqual(['queued', 'queued'])
  expect(
    entries.filter(entry => entry.type === 'message.released')
  ).toHaveLength(1)
  expect(entries.filter(entry => entry.type === 'message.queued')).toHaveLength(
    1
  )
})

test('3.8 The next send of any kind releases a queue a host replacement parked', async () => {
  const { routing, entries, routes, endTurn } = setup()
  await routing.send({ sessionId: 's', commandId: 'kept', text: 'later' })
  routing.parkAtOpen('s')
  await routing.reopen('s')
  endTurn()
  await routing.send({ sessionId: 's', commandId: 'next', text: 'now' })
  await vi.waitFor(() =>
    expect(outcomes(entries, 'kept')).toEqual(['delivered'])
  )
  expect(routes[0]).toBe('prompt')
})

test('3.9 A message that is not a user message is refused while a question is open, and nothing is recorded', async () => {
  const { routing, entries, routes } = setup(true)
  await expect(
    routing.send({
      sessionId: 's',
      commandId: 'role',
      text: 'yes',
      queue: false,
      kind: 'system'
    })
  ).rejects.toMatchObject({
    kind: 'invalid-request',
    message: 'A question is open; only a user message can answer it.'
  })
  expect(entries).toEqual([])
  expect(routes).toEqual([])
})

test('3.10 An answer carries the send’s metadata to the host', async () => {
  const sent: unknown[] = []
  const { routing } = setup(true, async ({ command }) => {
    sent.push(command)
    return undefined
  })
  const metadata = { tag: 'from-consumer', n: 1 }
  await expect(
    routing.send({
      sessionId: 's',
      commandId: 'answer',
      text: 'yes',
      queue: false,
      metadata
    })
  ).resolves.toBe('answered')
  expect(sent).toEqual([
    {
      type: 'reply',
      request: 'request',
      reply: { answers: { '1': { text: 'yes' } }, text: 'yes' },
      metadata
    }
  ])
})

test('3.11 Two concurrent sends with one id under a Stop hold queue one message and release once', async () => {
  const { routing, entries, endTurn } = setup()
  endTurn()
  routing.hold('s', 'stop')
  const send = { sessionId: 's', commandId: 'twice', text: 'go' }
  await expect(
    Promise.all([routing.send(send), routing.send(send)])
  ).resolves.toEqual(['queued', 'queued'])
  expect(entries.filter(entry => entry.type === 'message.queued')).toHaveLength(
    1
  )
  expect(
    entries.filter(entry => entry.type === 'message.released')
  ).toHaveLength(1)
})

test('a single-prompt provider waits for a new turn end between queued messages after Stop', async () => {
  let finishPrompt: (() => void) | undefined
  const fixture = setup(false, async () => {
    fixture.startTurn()
    await new Promise<void>(resolve => {
      finishPrompt = resolve
    })
    return { delivery: 'written' }
  })
  await fixture.routing.send(agentMessage('one'))
  await fixture.routing.send(agentMessage('two'))
  fixture.routing.hold('s', 'stop')
  fixture.endTurn()
  await vi.waitFor(() => expect(fixture.routes).toEqual([]))
  await fixture.routing.releaseQueue({ sessionId: 's', commandId: 'release' })
  await vi.waitFor(() => expect(fixture.routes).toEqual(['prompt']))
  finishPrompt?.()
  await vi.waitFor(() =>
    expect(outcomes(fixture.entries, 'one')).toEqual(['delivered'])
  )
  expect(fixture.routes).toEqual(['prompt'])
  fixture.endTurn()
  await vi.waitFor(() => expect(fixture.routes).toEqual(['prompt', 'prompt']))
  finishPrompt?.()
  await vi.waitFor(() =>
    expect(outcomes(fixture.entries, 'two')).toEqual(['delivered'])
  )
})

test.each([
  'unwritten',
  'confirmed',
  'uncertain',
  'failed'
] as const)('reopen settles %s evidence for the entire batch', async evidence => {
  const id = 'batch'
  const messageIds = ['one', 'two', 'three']
  const entries = [
    ...messageIds.map(messageId =>
      makeEntry('s', {
        type: 'message.queued',
        messageId,
        text: messageId
      })
    ),
    makeEntry('s', {
      type: 'message.handover',
      messageId: 'one',
      state: 'handed-over',
      batch: { commandId: id, messageIds }
    }),
    makeEntry('s', { type: 'turn.started', turnId: 'batch-turn' }),
    makeEntry('s', {
      type: 'turn.completed',
      turnId: 'batch-turn',
      outcome: 'completed'
    })
  ]
  const receipts = new Map<string, CommandEntry>()
  receipts.set(id, {
    id,
    command: {
      type: 'prompt-batch',
      messages: [
        { messageId: 'one', text: 'one' },
        { messageId: 'two', text: 'two' },
        { messageId: 'three', text: 'three' }
      ]
    },
    owningTurnId: null,
    writes: [],
    result:
      evidence === 'failed'
        ? {
            delivery: 'not-written',
            refused: {
              code: 'unsupported',
              message: 'Provider refused the batch.'
            }
          }
        : {
            delivery:
              evidence === 'confirmed'
                ? 'written'
                : evidence === 'unwritten'
                  ? 'not-written'
                  : 'unknown'
          }
  })
  const fixture = setup(false, undefined, entries, new Map(), receipts)
  fixture.enableBatch('content-blocks')
  if (evidence === 'confirmed') fixture.batchTurns.set(id, 'batch-turn')
  fixture.routing.parkAtOpen('s')
  await fixture.routing.reopen('s')
  const expected =
    evidence === 'unwritten'
      ? []
      : [
          evidence === 'confirmed'
            ? 'delivered'
            : evidence === 'uncertain'
              ? 'unknown'
              : 'failed'
        ]
  for (const messageId of messageIds)
    expect(outcomes(entries, messageId)).toEqual(expected)
  if (evidence === 'unwritten')
    expect(entries.at(-1)).toMatchObject({
      type: 'message.handover',
      state: 'missed'
    })
  if (evidence === 'uncertain') {
    fixture.batchTurns.set(id, 'batch-turn')
    fixture.endTurn()
    await vi.waitFor(() =>
      expect(outcomes(entries, 'three')).toEqual(['unknown', 'delivered'])
    )
    expect(entries.filter(row => row.type === 'message.user')).toHaveLength(3)
    const next = makeEntry('s', {
      type: 'message.user',
      messageId: 'next',
      text: 'next',
      steer: false
    })
    entries.push(
      next,
      makeEntry('s', { type: 'turn.started', turnId: 'next-turn' })
    )
    const index = TurnIndex.build(entries, null)
    const users = entries.filter(row => row.type === 'message.user')
    expect(index.turns.map(turn => turn.you)).toEqual([users[0]?.id, next.id])
    expect(
      index.items.filter(item => item.turn?.id === index.turns[0]?.id)
    ).toHaveLength(3)
    const active = TurnIndex.activeItems(entries, { index })
    for (const messageId of messageIds) {
      const at = { messageId }
      expect(
        finishWork(
          resolvePivotIndexInSteps(
            active,
            new Map(entries.map(row => [row.id, row])),
            at,
            's'
          )
        )
      ).toBe(0)
      expect(
        planRestore({ sessionId: 's', commandId: 'restore', at }, entries, null)
          .pivotTurn
      ).toBe(index.turns[0]?.id)
    }
  }
  expect(fixture.routes).toEqual([])
})

test('a queued command runs as a turn of its own, between the batches around it, in queue order', async () => {
  const sent: string[][] = []
  const fixture = setup(false, async input => {
    const { command } = input
    if (command.type === 'prompt') sent.push([command.text])
    if (command.type === 'prompt-batch') {
      sent.push(command.messages.map(message => message.text))
      fixture.batchTurns.set(input.id, `turn-${input.id}`)
    }
    fixture.startTurn()
    return { delivery: 'written' }
  })
  fixture.enableBatch('content-blocks')
  const texts = ['a', 'b', '/compact now', 'c', 'd', '/context']
  for (const [index, text] of texts.entries())
    await fixture.routing.send({
      sessionId: 's',
      commandId: `m${index}`,
      text,
      queue: true
    })
  const expected = [['a', 'b'], ['/compact now'], ['c', 'd'], ['/context']]
  for (const count of expected.keys()) {
    fixture.endTurn()
    await vi.waitFor(() => expect(sent).toHaveLength(count + 1))
  }
  expect(sent).toEqual(expected)
  await vi.waitFor(() =>
    expect(
      texts.map((_, index) => outcomes(fixture.entries, `m${index}`))
    ).toEqual(texts.map(() => ['delivered']))
  )
})

test('a continue that is only handed over keeps the Stop hold until its turn starts', async () => {
  const { routing, entries, routes, endTurn, handOverOnly } = setup()
  endTurn()
  handOverOnly()
  routing.hold('s', 'stop')
  const released = () =>
    entries.filter(entry => entry.type === 'message.released').length
  await expect(
    routing.continueTurn(
      { sessionId: 's', commandId: 'continue' },
      { turnId: 'cut', outcome: 'stopped' }
    )
  ).resolves.toBe('handed-over')
  expect(routes).toEqual(['continue'])
  expect(released()).toBe(0)
  // Another turn's start is not the continue's.
  routing.observe('s', [
    makeEntry('s', { type: 'turn.started', turnId: 'other' })
  ])
  await Promise.resolve()
  expect(released()).toBe(0)
  routing.observe('s', [
    makeEntry('s', {
      type: 'turn.started',
      turnId: 'continue',
      startedBy: { kind: 'continue', turnId: 'cut' }
    })
  ])
  await vi.waitFor(() => expect(released()).toBe(1))
})

test('a Stop after a handed-over continue is not lifted by that continue', async () => {
  const { routing, entries, endTurn, handOverOnly } = setup()
  endTurn()
  handOverOnly()
  routing.hold('s', 'stop')
  await routing.continueTurn(
    { sessionId: 's', commandId: 'continue' },
    { turnId: 'cut', outcome: 'stopped' }
  )
  routing.hold('s', 'stop-again')
  routing.observe('s', [
    makeEntry('s', {
      type: 'turn.started',
      turnId: 'continue',
      startedBy: { kind: 'continue', turnId: 'cut' }
    })
  ])
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(entries.some(entry => entry.type === 'message.released')).toBe(false)
})

test('a handed-over continue whose start is already in the log lets go of the hold at once', async () => {
  const { routing, entries, endTurn, handOverOnly } = setup(
    false,
    async input => {
      // The turn's start reaches the log before the send returns.
      if (input.command.type === 'continue')
        routing.observe('s', [
          makeEntry('s', {
            type: 'turn.started',
            turnId: 'continue',
            startedBy: { kind: 'continue', turnId: 'cut' }
          })
        ])
      return undefined
    }
  )
  endTurn()
  handOverOnly()
  routing.hold('s', 'stop')
  await expect(
    routing.continueTurn(
      { sessionId: 's', commandId: 'continue' },
      { turnId: 'cut', outcome: 'stopped' }
    )
  ).resolves.toBe('handed-over')
  expect(
    entries.filter(entry => entry.type === 'message.released')
  ).toHaveLength(1)
})
