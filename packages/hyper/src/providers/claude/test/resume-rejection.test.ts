import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

test.each([
  'unconfirmed-zero',
  'nonzero',
  'confirmed'
] as const)('real unstamped missing result and duplicate SDK error: %s', async scenario => {
  const { readFileSync } = await import('node:fs')
  const captured = JSON.parse(
    readFileSync(
      new URL('./fixtures/missing-resume.json', import.meta.url),
      'utf8'
    )
  ) as { result: Record<string, unknown>; error: Record<string, unknown> }
  const bundle = claude({ clientName: 'Hyper' }),
    keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] },
    resume: { vendorSessionId: String(captured.result['session_id']) },
    body: null
  }).state
  const feed = (dir: 'in' | 'out', frame: unknown) => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const last = keeper.record.at(-1)
    if (last?.kind !== 'bytes') throw Error('missing')
    const entry = { ...last, dir }
    return bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: stdio,
          dir,
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
  }
  feed('out', { kind: 'input', route: 'prompt', message: { uuid: 'prompt-1' } })
  if (scenario === 'confirmed')
    feed('in', {
      kind: 'message',
      message: {
        type: 'system',
        subtype: 'init',
        session_id: captured.result['session_id']
      }
    })
  const result = feed('in', {
    kind: 'message',
    message: {
      ...captured.result,
      ...(scenario === 'nonzero' ? { num_turns: 1 } : {})
    }
  })
  const status = result.find(output => output.type === 'resume-status')
  expect(status).toEqual({
    type: 'resume-status',
    status: 'missing',
    failure: {
      code: 'resume_target_not_found',
      kind: 'conversation-missing',
      vendorCode: 'resume_target_not_found',
      provider: 'claude',
      sessionId: 'session',
      raw: {
        ...captured.result,
        ...(scenario === 'nonzero' ? { num_turns: 1 } : {})
      },
      message: (captured.result['errors'] as string[]).join('\n')
    },
    ...(scenario === 'unconfirmed-zero' ? { promptNotStarted: 'prompt-1' } : {})
  })
  if (scenario === 'unconfirmed-zero') {
    expect(result).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          type: 'turn.completed',
          turnId: 'prompt-1',
          outcome: 'failed',
          failure: expect.objectContaining({
            kind: 'conversation-missing',
            raw: captured.result,
            provider: 'claude'
          }),
          error: (captured.result['errors'] as string[]).join('\n')
        })
      })
    )
    expect(result.filter(output => output.type === 'turn-ended')).toHaveLength(
      1
    )
  }
  const duplicate = feed('in', {
    kind: 'error',
    message: captured.error['message'],
    error: captured.error
  })
  expect(
    duplicate.some(
      output =>
        output.type === 'problem' ||
        output.type === 'turn-ended' ||
        (output.type === 'event' && output.event.type === 'turn.completed')
    )
  ).toBe(false)
  expect(duplicate.some(output => output.type === 'raw')).toBe(true)
})

test('stream failure finishes open text, tools and helpers once', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  state.turn = 'turn'
  state.unfinishedText['item'] = { text: 'partial', helper: null }
  state.activeTools['tool'] = { name: 'Bash', input: {}, helper: null }
  state.helpers['helper'] = { taskId: 'task', name: 'agent', background: true }
  state.unfinishedText['helper-item'] = {
    text: 'helper partial',
    helper: 'helper'
  }
  state.activeTools['helper-tool'] = {
    name: 'Read',
    input: {},
    helper: 'helper'
  }
  const feed = () => {
    keeper.inbound(
      `${JSON.stringify({ kind: 'error', message: 'stream failed', error: {} })}\n`
    )
    const entry = keeper.record.at(-1)
    if (entry?.kind !== 'bytes') throw Error('missing')
    return bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: stdio,
          dir: 'in',
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
  }
  const out = feed()
  expect(out.filter(item => item.type === 'final')).toHaveLength(2)
  expect(
    out.filter(
      item => item.type === 'event' && item.event.type === 'tool.completed'
    )
  ).toHaveLength(2)
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'helper.completed',
        helperId: 'helper',
        outcome: 'stopped'
      })
    })
  )
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'turn.completed',
        turnId: 'turn',
        outcome: 'failed',
        error: 'stream failed'
      })
    })
  )
  expect(state.turn).toBeNull()
  expect(Object.keys(state.unfinishedText)).toEqual([])
  expect(Object.keys(state.activeTools)).toEqual([])
  expect(Object.keys(state.helpers)).toEqual([])
})
