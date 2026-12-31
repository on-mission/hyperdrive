import { readFileSync } from 'node:fs'
import { expect, onTestFinished, test, vi } from 'vitest'
import { CommandInbox } from '../../../host/commands.js'
import { MemorySessionLedger } from '../../../host/ledger.js'
import { pump } from '../../../host/pump.js'
import { opId } from '../../../keeper/record.js'
import {
  FakeKeeper,
  incarnation,
  sessionId,
  stdio
} from '../../../test/fake-keeper.js'
import { antigravity } from '../index.js'
import type { State } from '../state.js'

/** A host takes over an agy whose saved session was still being reopened. */

const vendorSessionId = 'vendor-9'
const recorded = JSON.parse(
  readFileSync(
    new URL('./fixtures/session-reopen.json', import.meta.url),
    'utf8'
  )
) as {
  'session/resume': { frames: unknown[]; missing: unknown }
}
/** agy's `initialize` answer, which offers `session/resume`. */
const initialized = recorded['session/resume'].frames[0]

const line = (frame: unknown) => `${JSON.stringify(frame)}\n`
const reply = (id: string, result: unknown = {}) =>
  line({ jsonrpc: '2.0', id, result })
const replayed = (sessionUpdate: string, text: string) =>
  line({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: vendorSessionId,
      update: { sessionUpdate, content: { type: 'text', text } }
    }
  })

/** Every request in the record that went to agy, in order. */
const requests = (keeper: FakeKeeper) =>
  keeper.record.flatMap(entry =>
    entry.kind === 'bytes' && entry.dir === 'out'
      ? [JSON.parse(Buffer.from(entry.bytes).toString()).method as string]
      : []
  )

/** What the build before `session/resume` wrote: each request under its own id. */
const earlierBuild = async (
  keeper: FakeKeeper,
  steps: readonly { method: string; answer?: string }[]
) => {
  const port = keeper.connect()
  await port.identify()
  const lease = await port.acquire(1, 1)
  for (const { method, answer } of steps) {
    await port.write(lease, {
      connection: stdio,
      opId: opId.send(incarnation, method),
      bytes: Buffer.from(line({ jsonrpc: '2.0', id: method, method }))
    })
    keeper.completeNext('written')
    if (answer !== undefined) keeper.inbound(answer)
  }
  await port.release(lease)
}

/** This build's host over the same Keeper record. */
const takeOver = (keeper: FakeKeeper, epoch: number) => {
  const controller = new AbortController()
  const caughtUp = Promise.withResolvers<void>()
  let state: State | undefined
  const provider = antigravity({ clientName: 'Hyper test' })
  const result = pump({
    store: {
      replayFrom: { seq: 0, byteOffset: 0 },
      savedSeq: null,
      shownKeys: new Set(),
      finalizedItems: new Set()
    },
    keeper: keeper.connect(),
    epoch,
    agent: provider.agent,
    start: {
      nodeBinary: process.execPath,
      mode: 'resume',
      sessionId,
      incarnation,
      body: null,
      resume: { vendorSessionId },
      folder: '/tmp/antigravity-takeover',
      settings: { model: 'gemini-4-carbon', settings: { effort: 'medium' } },
      tools: { hash: '', tools: [] }
    },
    effects: {
      commit: vi.fn(async () => {}),
      openRequest: vi.fn(),
      closeRequest: vi.fn(),
      commandUpdated: vi.fn(),
      unknownWrite: vi.fn()
    },
    ledger: new MemorySessionLedger(),
    commands: new CommandInbox(),
    onState: next => {
      state = next
    },
    onReady: () => caughtUp.resolve(),
    signal: controller.signal
  })
  const stop = async () => {
    controller.abort()
    await result
  }
  onTestFinished(stop)
  return {
    caughtUp: caughtUp.promise,
    stop,
    state: () => state,
    /** Waits for the next request, and lets Keeper finish writing it. */
    async next(count: number) {
      await vi.waitFor(() => expect(requests(keeper)).toHaveLength(count))
      keeper.completeNext('written')
      return requests(keeper).at(-1)
    }
  }
}

test('a host that takes over an unanswered session/load sends no second reopen, and its late history opens no turn', async () => {
  const keeper = new FakeKeeper()
  await earlierBuild(keeper, [
    { method: 'initialize', answer: line(initialized) },
    { method: 'session/load' }
  ])
  const host = takeOver(keeper, 2)
  await host.caughtUp
  expect(requests(keeper)).toEqual(['initialize', 'session/load'])

  keeper.inbound(replayed('user_message_chunk', 'an earlier question'))
  keeper.inbound(replayed('agent_message_chunk', 'an earlier answer'))
  keeper.inbound(reply('session/load'))
  // The load's own answer carries on the startup, and it is the only one.
  expect(await host.next(3)).toBe('session/set_model')
  keeper.inbound(reply('session/set_model'))
  await vi.waitFor(() => expect(host.state()?.ready).toBe(true))
  expect(host.state()).toMatchObject({ turn: null, setup: [] })
  expect(requests(keeper)).toEqual([
    'initialize',
    'session/load',
    'session/set_model'
  ])
})

test('a load answered before the takeover, with no turn yet, is not reopened', async () => {
  const keeper = new FakeKeeper()
  await earlierBuild(keeper, [
    { method: 'initialize', answer: line(initialized) },
    { method: 'session/load', answer: reply('session/load') },
    { method: 'session/set_model' }
  ])
  const host = takeOver(keeper, 2)
  await host.caughtUp
  keeper.inbound(reply('session/set_model'))
  await vi.waitFor(() => expect(host.state()?.ready).toBe(true))
  expect(host.state()?.setup).toEqual([])
  expect(requests(keeper)).toEqual([
    'initialize',
    'session/load',
    'session/set_model'
  ])
})

test('a refused resume sends its load, once, across a takeover', async () => {
  const keeper = new FakeKeeper()
  const first = takeOver(keeper, 1)
  expect(await first.next(1)).toBe('initialize')
  keeper.inbound(line(initialized))
  expect(await first.next(2)).toBe('session/resume')
  keeper.inbound(
    line({
      jsonrpc: '2.0',
      id: 'session/resume',
      error: recorded['session/resume'].missing
    })
  )
  // The load is a send of its own, not taken for the resume already sent.
  expect(await first.next(3)).toBe('session/load')
  await first.stop()

  const second = takeOver(keeper, 2)
  await second.caughtUp
  keeper.inbound(reply('session/load'))
  expect(await second.next(4)).toBe('session/set_model')
  expect(requests(keeper)).toEqual([
    'initialize',
    'session/resume',
    'session/load',
    'session/set_model'
  ])
})
