import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor, RequestId } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('answer encodes callback-result with the stored response payload', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const start = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  start.turn = 'turn-1'
  start.opened = true
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({
      kind: 'callback',
      id: 'vendor-approval',
      name: 'needs-input',
      input: { prompt: 'allow?' }
    })}\n`
  )
  const entry = keeper.record.at(-1)!
  const opened = bundle.agent.fold.apply(start, entry, {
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
  })
  const openedRequest = opened.out.find(
    (item): item is Extract<typeof item, { type: 'request-opened' }> =>
      item.type === 'request-opened' && item.what.kind === 'approval'
  )
  const request = openedRequest?.request as RequestId
  expect(request).toBeDefined()
  const encoded = bundle.agent.driver.encode(
    opened.state,
    {
      type: 'answer',
      request,
      answer: { response: { allowed: true } }
    },
    'answer-1'
  )
  expect(encoded).toEqual([
    expect.objectContaining({
      bytes: expect.any(Buffer)
    })
  ])
  const frame = JSON.parse(
    (Array.isArray(encoded) ? encoded[0]?.bytes : undefined)
      ?.toString('utf8')
      .trim() ?? '{}'
  ) as { kind?: string; id?: string; result?: unknown }
  expect(frame).toMatchObject({
    kind: 'callback-result',
    id: 'vendor-approval',
    result: { allowed: true }
  })
})

test('a tool approval offers approve and reject, and a reject carries its note as the reason', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const start = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  start.turn = 'turn-1'
  start.opened = true
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({
      kind: 'callback',
      id: 'vendor-approval',
      name: 'cursor-tool-approval',
      input: { kind: 'shell', command: 'rm a', workingDirectory: '/work' }
    })}\n`
  )
  const entry = keeper.record.at(-1)!
  const opened = bundle.agent.fold.apply(start, entry, {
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
  })
  const asked = opened.out.find(
    (item): item is Extract<typeof item, { type: 'request-opened' }> =>
      item.type === 'request-opened' && item.what.kind === 'approval'
  )
  expect(asked?.what).toMatchObject({
    subject: {
      choices: [
        { id: 'approve', effect: 'approve' },
        { id: 'reject', effect: 'decline', takesNote: true }
      ]
    }
  })
  const result = (
    answer: 'approve' | 'reject' | { choiceId: string; note: string }
  ) => {
    const encoded = bundle.agent.driver.encode(
      opened.state,
      { type: 'answer', request: asked?.request as RequestId, answer },
      'answer-1'
    )
    return JSON.parse(
      (Array.isArray(encoded) ? encoded[0]?.bytes : undefined)
        ?.toString('utf8')
        .trim() ?? '{}'
    ).result
  }
  expect(result('approve')).toEqual({ kind: 'approved' })
  expect(result('reject')).toEqual({
    kind: 'rejected',
    reason: 'User declined tool execution.'
  })
  expect(result({ choiceId: 'reject', note: 'rename it instead' })).toEqual({
    kind: 'rejected',
    reason: 'rename it instead'
  })
})
