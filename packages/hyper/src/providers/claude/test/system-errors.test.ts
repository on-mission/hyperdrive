import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

// Shapes come from the pinned Agent SDK's sdk.d.ts, not live captures.
const cases = [
  [
    {
      type: 'system',
      subtype: 'session_writes_lost',
      error_code: 'ENOSPC',
      lost: ['transcript']
    },
    'Claude could not save transcript (ENOSPC).',
    false
  ],
  [
    {
      type: 'system',
      subtype: 'permission_denied',
      tool_name: 'Bash',
      tool_use_id: 'tool',
      message: 'The requested action was denied.'
    },
    'The requested action was denied.',
    false
  ]
] as const

const harness = () => {
  const bundle = claude({ clientName: 'Hyper' }),
    keeper = new FakeKeeper()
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
  const feed = (value: unknown, plain = false) => {
    keeper.inbound(plain ? `${String(value)}\n` : `${JSON.stringify(value)}\n`)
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
  return { feed }
}

test.each(
  cases
)('Claude system %s remains visible with the original attached', (message, text, retrying) => {
  const out = harness().feed({ kind: 'message', message })
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'raw',
      frame: { kind: 'message', message }
    })
  )
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'error',
        turnId: 'turn',
        message: text,
        retrying,
        failure: expect.objectContaining({ provider: 'claude', raw: message })
      })
    })
  )
})

test('failed MCP init servers are reported once with the original frame', () => {
  const { feed } = harness()
  const message = {
    type: 'system',
    subtype: 'init',
    session_id: 'session',
    mcp_servers: [
      { name: 'broken', status: 'failed' },
      { name: 'auth', status: 'needs-auth' },
      { name: 'healthy', status: 'connected' }
    ]
  }
  const first = feed({ kind: 'message', message })
  const errors = first.filter(
    o => o.type === 'event' && o.event.type === 'error'
  )
  expect(errors).toHaveLength(2)
  expect(errors).toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({
        message: "The MCP server 'broken' failed to start.",
        failure: expect.objectContaining({ raw: message })
      })
    })
  )
  expect(errors).toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({
        message: "The MCP server 'auth' needs you to sign in."
      })
    })
  )
  expect(
    feed({ kind: 'message', message }).filter(
      o => o.type === 'event' && o.event.type === 'error'
    )
  ).toHaveLength(0)
})

test('an unreadable line is visible, while an unknown message is raw only', () => {
  const { feed } = harness()
  const unreadable = feed('not valid json', true)
  expect(unreadable).toContainEqual(
    expect.objectContaining({ type: 'raw', frame: 'not valid json' })
  )
  expect(unreadable).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'error',
        message: 'Claude sent a message Hyper could not read.',
        failure: expect.objectContaining({ raw: 'not valid json' })
      })
    })
  )
  const malformed = feed({ kind: 'message', message: null })
  expect(malformed).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'error',
        message: 'Claude sent a message Hyper could not read.'
      })
    })
  )
  const unknown = feed({
    kind: 'message',
    message: { type: 'new_type', future: true }
  })
  expect(unknown.map(o => o.type)).toEqual(['raw'])
})
