import type { JsonValue } from '../../events/values.js'
import { opId, type RequestId } from '../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../test/fake-keeper.js'
import { fakeProvider, line } from '../../test/fake-provider.js'
import { createAppTools } from '../agent/app-tools.js'
import { drive } from '../agent/drive.js'
import { createEffects } from '../agent/effects.js'
import type { HostHooks, LiveAgent } from '../agent/live.js'
import { createOpenPrompts } from '../agent/open-prompts.js'
import { createOpenSteers } from '../agent/open-steers.js'
import { CommandInbox } from '../commands.js'
import type { CommandEntry } from '../ledger.js'
import type { PumpCommit } from '../pump.js'
import type { DurableSessionStore } from '../session-store.js'

export const turnIds = ['one', 'two', 'three', 'four'] as const
const encoded = { connection: stdio, bytes: Buffer.from('user input') }

export const driveRecord = async (seed?: DurableSessionStore<JsonValue>) => {
  const keeper = new FakeKeeper()
  const writer = keeper.connect()
  const identity = await writer.identify()
  const lease = await writer.acquire(1, identity.protocolVersion)
  const write = async (entry: CommandEntry) => {
    await seed?.ledger.saveCommand(entry)
    await writer.write(lease, {
      ...encoded,
      opId: opId.command(incarnation, entry.id, 0)
    })
    keeper.completeNext('written')
  }
  for (const [index, turnId] of turnIds.entries()) {
    // The first receipt is on the far side of turn three's replay boundary
    // when the child is killed. The second receipt is still in Keeper.
    if (index === 2 || index === 3) {
      const id = 'split-command'
      if (index === 2)
        await seed?.ledger.saveCommand({
          id,
          command: { type: 'set-model', settings: {} },
          owningTurnId: null,
          writes: [encoded, encoded]
        })
      await writer.write(lease, {
        ...encoded,
        opId: opId.command(incarnation, id, index - 2)
      })
      keeper.completeNext('written')
    }
    if (index === 2) {
      await write({
        id: 'host-tools',
        command: { type: 'set-host-tools', tools: { hash: 'new', tools: [] } },
        owningTurnId: null,
        writes: [encoded]
      })
      // The provider has accepted the write but has yet to report its tools.
    }
    const promptId = `prompt-${turnId}`
    await write({
      id: promptId,
      command: { type: 'prompt', text: promptId },
      owningTurnId: null,
      ...(index === 0 ? { carriesHandoff: true } : {}),
      writes: [encoded],
      result: { delivery: 'written' }
    })
    keeper.inbound(line({ type: 'start', turn: turnId, commandId: promptId }))
    for (let i = 0; i < 1100; i++)
      keeper.inbound(
        line({ type: 'event', item: `${turnId}-${i}`, text: 'x'.repeat(200) })
      )
    const steerId = `steer-${turnId}`
    await write({
      id: steerId,
      command: { type: 'steer', text: steerId },
      owningTurnId: turnId,
      writes: [encoded]
    })
    if (index === 0 || index === 2) {
      const commandId = `stop-${turnId}`
      await writer.note(lease, {
        opId: opId.note(incarnation, 'interrupt-intent', commandId),
        bytes: Buffer.from(
          JSON.stringify({
            type: 'interrupt-intent',
            commandId,
            reason: 'stop'
          })
        )
      })
    }
    keeper.inbound(line({ type: 'steer-result', id: steerId }))
    if (index === 1 || index === 3)
      keeper.inbound(line({ type: 'steer-delivered', id: steerId }))
    if (index === 0) {
      await write({
        id: 'unknown-steer',
        command: { type: 'steer', text: 'unknown steer' },
        owningTurnId: turnId,
        writes: [encoded]
      })
      keeper.inbound(line({ type: 'steer-unknown', id: 'unknown-steer' }))
    }
    const request = `request-${turnId}` as RequestId
    await write({
      id: `answer-${turnId}`,
      command: {
        type: 'tool-result',
        request,
        result: { text: turnId, failed: false }
      },
      owningTurnId: turnId,
      writes: [encoded]
    })
    keeper.inbound(
      line({
        type: 'disposition',
        request,
        status: 'rejected',
        failure: {
          code: 'fixture-refusal',
          message: 'Fixture answer rejected.'
        }
      })
    )
    keeper.inbound(
      line(
        index < 2
          ? { type: 'end', turn: turnId }
          : { type: 'end', turn: turnId, settled: true }
      ) +
        line({
          type: 'event',
          item: `completed-${turnId}`,
          text: '',
          event: { type: 'turn.completed', turnId, outcome: 'completed' }
        })
    )
  }
  await writer.release(lease)
  keeper.calls.length = 0
  return keeper
}

export const driveCatchUp = (
  store: DurableSessionStore<JsonValue>,
  keeper: FakeKeeper,
  hooks: HostHooks,
  observe: {
    committed?: (batch: PumpCommit<JsonValue>, live: LiveAgent) => Promise<void>
    handoff: NonNullable<Parameters<typeof drive>[1]['onHandoffDelivered']>
  }
) => {
  const fake = fakeProvider()
  const provider = {
    ...fake,
    agent: { ...fake.agent, steerMayStaySilent: true }
  }
  const live: LiveAgent = {
    store,
    keeper: keeper.connect() as LiveAgent['keeper'],
    dispose() {},
    commands: new CommandInbox(),
    queueHeld: () => true,
    promptBlocked: () => 'held',
    controller: new AbortController(),
    tools: createAppTools({
      run: async () => {
        throw new Error('Catch-up dispatched a tool')
      },
      declaredTool: () => undefined,
      finish: async () => undefined,
      reply: async () => undefined,
      failed: () => undefined
    }),
    requests: new Map(),
    known: new Map(),
    exposureWaiters: new Map(),
    closeWaiters: new Map(),
    forkSupport: undefined,
    prompts: createOpenPrompts(store.submittedPromptsAwaitingStart().pending),
    steers: createOpenSteers({
      hasCompletedTurn: (id, before) => store.hasCompletedTurn(id, before),
      mayStaySilent: true
    }),
    stopWaiters: new Set(),
    settingsReplies: new Map(),
    hostToolsReplies: new Map(),
    hostToolsWaiters: new Set(),
    forkReplies: new Map(),
    commandsReplies: new Map(),
    goalReplies: new Map(),
    mcpReplies: new Map(),
    workReplies: new Map(),
    stateWaiters: new Set(),
    progress: 0,
    visible: true,
    ready: false,
    child: null,
    result: Promise.resolve(null)
  }
  const notifyStopWaiters = () => undefined
  const effects = createEffects({ live, hooks, notifyStopWaiters })
  return drive(provider, {
    live,
    effects: {
      ...effects,
      async commit(batch, harnessAdvanced) {
        await effects.commit(batch, harnessAdvanced)
        await observe.committed?.(batch, live)
      }
    },
    socketRoot: '/',
    nodeBinary: process.execPath,
    report: undefined,
    epoch: 2,
    onReady: () => live.controller.abort(),
    onExited: () => undefined,
    canDispatchTool: () => false,
    notifyStopWaiters,
    onHandoffDelivered: observe.handoff
  })
}

export const transferHandoff = (text: string) => {
  process.send?.({ type: 'handoff', text })
}
