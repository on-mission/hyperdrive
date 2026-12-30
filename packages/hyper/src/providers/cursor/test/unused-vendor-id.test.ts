import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

const base = {
  folder: '/work',
  sessionId: 'session' as SessionId,
  incarnation,
  settings: { model: 'composer-2.5', folder: '/work' },
  tools: { hash: '', tools: [] }
}

const anchorAt = (entry: { stamp: { seq: number } }, byteOffset: number) =>
  ({
    incarnation,
    connection: stdio,
    dir: 'in' as const,
    seq: entry.stamp.seq,
    byteOffset
  }) satisfies MessageAnchor

test('new agent reports vendor-session on first outbound prompt, not on opened', () => {
  const fold = cursor({ clientName: 'Hyper' }).agent.fold
  let state = fold.initial({
    nodeBinary: process.execPath,
    ...base,
    mode: 'new'
  }).state
  const keeperOpen = new FakeKeeper()
  keeperOpen.inbound(
    `${JSON.stringify({ kind: 'opened', agentId: 'agent-1' })}\n`
  )
  const openEntry = keeperOpen.record.at(-1)!
  const opened = fold.apply(state, openEntry, {
    incarnation,
    startByte: 0,
    anchorAt: o => anchorAt(openEntry, o)
  })
  expect(
    opened.out.some(
      item =>
        item.type === 'vendor-session' &&
        item.resume.vendorSessionId === 'agent-1'
    )
  ).toBe(false)
  expect(opened.state.agentId).toBe('agent-1')
  state = { ...opened.state, opened: true }
  const keeper = new FakeKeeper()
  const encoded = cursor({ clientName: 'Hyper' }).agent.driver.encode(
    state,
    { type: 'prompt', text: 'hi' },
    't1'
  )
  if (!Array.isArray(encoded)) throw new Error('encode failed')
  keeper.record.push({
    kind: 'bytes',
    dir: 'out',
    connection: stdio,
    opId: null,
    bytes: encoded[0]!.bytes,
    stamp: { seq: 2, wallMs: 2, monoMs: 2, formatVersion: 1 }
  })
  const entry = keeper.record.at(-1)!
  const afterPrompt = fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: o => anchorAt(entry, o)
  })
  expect(
    afterPrompt.out.some(
      item =>
        item.type === 'vendor-session' &&
        item.resume.vendorSessionId === 'agent-1'
    )
  ).toBe(true)
})

test('resume by id reports vendor-session on opened', () => {
  const fold = cursor({ clientName: 'Hyper' }).agent.fold
  const state = fold.initial({
    nodeBinary: process.execPath,
    ...base,
    mode: 'resume',
    resume: { vendorSessionId: 'agent-1' },
    body: null
  }).state
  const keeper = new FakeKeeper()
  keeper.inbound(`${JSON.stringify({ kind: 'opened', agentId: 'agent-1' })}\n`)
  const entry = keeper.record.at(-1)!
  const result = fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: o => anchorAt(entry, o)
  })
  expect(result.out.filter(item => item.type === 'vendor-session')).toEqual([
    { type: 'vendor-session', resume: { vendorSessionId: 'agent-1' } }
  ])
  expect(result.out).toContainEqual({
    type: 'resume-status',
    status: 'confirmed'
  })
})
