import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, Provider } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/** A change of mode in both directions, under Full access and under Supervised. The concrete mode is sent and reported only once agy confirms it. */

const incarnation = 'mode-change' as Incarnation
const connection = 'stdio#0' as ConnectionId

const frame = (
  seq: number,
  value: unknown
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(value)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: b => ({ incarnation, connection, dir: 'in', seq, byteOffset: b })
  }
})

const note = (
  seq: number,
  commandId: string,
  settings: Record<string, unknown>
): RecordEntry =>
  ({
    kind: 'note',
    opId: `n/${seq}`,
    bytes: Buffer.from(
      JSON.stringify({
        type: 'command-note',
        commandId,
        note: { type: 'antigravity-settings', settings }
      })
    ),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }) as RecordEntry

const noteCtx = (seq: number): FoldContext => ({
  incarnation,
  startByte: 0,
  anchorAt: b => ({
    incarnation,
    connection: 'note',
    dir: 'note',
    seq,
    byteOffset: b
  })
})

/** Starts a session with these settings, answering each setup send agy is asked for. */
const started = (settings: Record<string, unknown>) => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  let state: unknown = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' }
  }).state
  let seq = 1
  const feed = (value: unknown) => {
    const step = provider.agent.fold.apply(
      state as never,
      frame(seq, value).entry,
      frame(seq, value).ctx
    ) as { state: unknown; out: FoldOutput<Body>[] }
    seq += 1
    state = step.state
    return step.out
  }
  feed({
    jsonrpc: '2.0',
    id: 'initialize',
    result: { agentInfo: { version: '1.6.0' } }
  })
  let pending = feed({
    jsonrpc: '2.0',
    id: 'session/new',
    result: { sessionId: 'v1' }
  })
  while (pending.some(item => item.type === 'send')) {
    const send = pending.find(item => item.type === 'send') as {
      actionId: string
    }
    pending = feed({ jsonrpc: '2.0', id: send.actionId, result: {} })
  }
  return {
    provider,
    state,
    nextSeq: () => {
      seq += 1
      return seq
    }
  }
}

/** Sends a change of settings, answers agy's confirmation, and returns the mode agy was asked for and the report. */
const change = (
  ctx: ReturnType<typeof started>,
  commandId: string,
  settings: Record<string, unknown>
) => {
  const seq = ctx.nextSeq()
  const folded = ctx.provider.agent.fold.apply(
    ctx.state as never,
    note(seq, commandId, settings),
    noteCtx(seq)
  ) as { state: unknown; out: FoldOutput<Body>[] }
  const modeSend = folded.out.find(
    item =>
      item.type === 'send' && item.actionId === `settings/${commandId}/mode`
  )
  const asked =
    modeSend?.type === 'send'
      ? JSON.parse(Buffer.from(modeSend.bytes).toString()).params.modeId
      : undefined
  if (asked === undefined)
    return {
      asked,
      report: folded.out.find(item => item.type === 'settings-result'),
      state: folded.state
    }
  const reply = frame(seq + 1, {
    jsonrpc: '2.0',
    id: `settings/${commandId}/mode`,
    result: {}
  })
  const done = ctx.provider.agent.fold.apply(
    folded.state as never,
    reply.entry,
    reply.ctx
  ) as { state: unknown; out: FoldOutput<Body>[] }
  return {
    asked,
    report: done.out.find(item => item.type === 'settings-result'),
    state: done.state
  }
}

const full = (interaction: string) => ({
  model: 'gemini-4-carbon',
  settings: { effort: 'medium', permission: 'full', interaction }
})

test('under Full access: plan to default sends the default mode, and reports it only once agy confirms', () => {
  const ctx = started(full('plan'))
  const back = change(ctx, 'to-default', {
    model: 'gemini-4-carbon',
    settings: { effort: 'medium', permission: 'full', interaction: 'default' }
  })
  expect(back.asked).toBe('default')
  expect(back.report).toMatchObject({
    result: {
      kind: 'applied',
      reported: { settings: { interaction: 'default' } }
    }
  })
})

test('under Full access: default to plan sends the plan mode', () => {
  const ctx = started(full('default'))
  const to = change(ctx, 'to-plan', {
    model: 'gemini-4-carbon',
    settings: { effort: 'medium', permission: 'full', interaction: 'plan' }
  })
  expect(to.asked).toBe('plan')
  expect(to.report).toMatchObject({
    result: { kind: 'applied', reported: { settings: { interaction: 'plan' } } }
  })
})

test('under Supervised: plan to default and back each send their mode', () => {
  const sup = (interaction: string) => ({
    model: 'gemini-4-carbon',
    settings: { effort: 'medium', permission: 'supervised', interaction }
  })
  const ctx = started(sup('plan'))
  const back = change(ctx, 'sup-default', sup('default'))
  expect(back.asked).toBe('default')
  const again = change({ ...ctx, state: back.state }, 'sup-plan', sup('plan'))
  expect(again.asked).toBe('plan')
})

test('a change to the mode already confirmed sends nothing', () => {
  const ctx = started(full('default'))
  const same = change(ctx, 'same', full('default'))
  expect(same.asked).toBeUndefined()
  expect(same.report).toMatchObject({ result: { kind: 'applied' } })
})

/**
 * A change whose set_mode agy answers after reporting another mode: the
 * report is what agy has, not the mode that was asked for.
 */
const changeReporting = (
  ctx: ReturnType<typeof started>,
  commandId: string,
  settings: Record<string, unknown>,
  reportedMode: string
) => {
  const seq = ctx.nextSeq()
  const folded = ctx.provider.agent.fold.apply(
    ctx.state as never,
    note(seq, commandId, settings),
    noteCtx(seq)
  ) as { state: unknown; out: FoldOutput<Body>[] }
  const told = frame(seq, {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'v1',
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: reportedMode
      }
    }
  })
  const heard = ctx.provider.agent.fold.apply(
    folded.state as never,
    told.entry,
    told.ctx
  ) as { state: unknown }
  const reply = frame(seq, {
    jsonrpc: '2.0',
    id: `settings/${commandId}/mode`,
    result: {}
  })
  const done = ctx.provider.agent.fold.apply(
    heard.state as never,
    reply.entry,
    reply.ctx
  ) as { out: readonly FoldOutput<Body>[] }
  return done.out.find(item => item.type === 'settings-result')
}

test('a change agy answers in another mode reports the mode agy has', () => {
  const ctx = started(full('default'))
  const report = changeReporting(
    ctx,
    'plan-but-default',
    full('plan'),
    'default'
  )
  expect(report).toMatchObject({
    result: {
      kind: 'applied',
      reported: { settings: { interaction: 'default' } }
    }
  })
})

test('a session that opens in a mode agy reports otherwise is ended, and stated, as that mode', () => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  let state: unknown = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {
      model: 'gemini-4-carbon',
      settings: {
        effort: 'medium',
        permission: 'supervised',
        interaction: 'plan'
      }
    },
    tools: { tools: [], hash: '' }
  }).state
  let seq = 1
  const feed = (dir: 'in' | 'out', value: unknown) => {
    const next = frame(seq, value)
    const step = provider.agent.fold.apply(
      state as never,
      dir === 'in'
        ? next.entry
        : ({ ...next.entry, dir: 'out' } as unknown as RecordEntry),
      next.ctx
    ) as { state: unknown; out: readonly FoldOutput<Body>[] }
    seq += 1
    state = step.state
    return step.out
  }
  feed('in', {
    jsonrpc: '2.0',
    id: 'initialize',
    result: { agentInfo: { version: '1.6.0' } }
  })
  let pending = feed('in', {
    jsonrpc: '2.0',
    id: 'session/new',
    result: { sessionId: 'v1' }
  })
  while (pending.some(item => item.type === 'send')) {
    const send = pending.find(item => item.type === 'send') as {
      actionId: string
    }
    if (send.actionId === 'session/set_mode')
      feed('in', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v1',
          update: {
            sessionUpdate: 'current_mode_update',
            currentModeId: 'default'
          }
        }
      })
    pending = feed('in', { jsonrpc: '2.0', id: send.actionId, result: {} })
  }
  feed('out', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    method: 'session/prompt',
    params: {}
  })
  const ended = feed('in', {
    jsonrpc: '2.0',
    id: 'command/c1/0',
    result: { stopReason: 'end_turn' }
  })
  expect(ended).toContainEqual(
    expect.objectContaining({
      type: 'turn-ended',
      settled: true,
      body: expect.objectContaining({
        settings: expect.objectContaining({
          settings: expect.objectContaining({ interaction: 'default' })
        })
      })
    })
  )
})
