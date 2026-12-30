import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

// What the worker says when it starts decides whether it can be asked.
const started = (frame: object) => {
  const { agent } = claude({ clientName: 'Hyper' })
  const keeper = new FakeKeeper()
  const state = agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  const apply = (value: object) => {
    keeper.inbound(`${JSON.stringify(value)}\n`)
    const entry = keeper.record.at(-1)
    if (entry?.kind !== 'bytes') throw new Error('missing entry')
    return agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      })
    }).out
  }
  apply(frame)
  return { agent, state, apply }
}

test('a Claude worker started before it took the call refuses to list', () => {
  const { agent, state } = started({ kind: 'started' })
  const encoded = agent.driver.encode(state, { type: 'list-commands' }, 'c1')
  expect(encoded).toMatchObject({ refused: { code: 'restart-required' } })
})

test('a Claude worker that takes the call is asked, and its answer is the list', () => {
  const { agent, state, apply } = started({
    kind: 'started',
    reads: ['supportedCommands']
  })
  const encoded = agent.driver.encode(state, { type: 'list-commands' }, 'c1')
  if (!Array.isArray(encoded) || !('bytes' in encoded[0]!))
    throw new Error('refused')
  expect(JSON.parse(Buffer.from(encoded[0].bytes).toString())).toEqual({
    kind: 'control',
    id: 'commands/c1',
    method: 'supportedCommands'
  })
  const rows = [
    { name: 'review', description: 'Review', argumentHint: '', builtin: true }
  ]
  const out = apply({ kind: 'control-result', id: 'commands/c1', result: rows })
  expect(out.find(item => item.type === 'commands-result')).toEqual({
    type: 'commands-result',
    commandId: 'c1',
    result: {
      commands: [
        {
          name: 'review',
          description: 'Review',
          source: 'built-in',
          invoke: '/review'
        }
      ],
      raw: rows
    }
  })
})
