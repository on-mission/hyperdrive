import { PassThrough } from 'node:stream'
import type { Query } from '@anthropic-ai/claude-agent-sdk'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'
import { serveClaudeWorker } from '../worker-stdio.js'

test.each([
  { controlError: `control failure\n${'details'.repeat(1000)}`, kind: 'other' }
])('SDK control and fork errors survive as $kind with the original raw error', async ({
  controlError,
  kind
}) => {
  const stdin = new PassThrough(),
    stdout = new PassThrough()
  const frames: Array<Record<string, unknown>> = []
  stdout.on('data', chunk => frames.push(JSON.parse(String(chunk))))
  const forkError = 'fork failed: vendor-specific detail\nsecond line'
  serveClaudeWorker({
    stdin,
    stdout,
    sdk: {
      query: () =>
        ({
          close() {},
          setModel: async () => {
            throw new Error(controlError)
          },
          setPermissionMode: async () => ({ mode: 'acceptEdits' }),
          applyFlagSettings: async () => null,
          async *[Symbol.asyncIterator]() {
            await new Promise<void>(() => {})
          }
        }) as unknown as Query,
      createSdkMcpServer: () => {
        throw new Error('unexpected')
      },
      forkSession: async () => {
        throw new Error(forkError)
      }
    }
  })
  const send = (frame: unknown) => stdin.write(`${JSON.stringify(frame)}\n`)
  send({ kind: 'start' })
  const controls = [
    { kind: 'control', id: 'model/change', method: 'setModel', value: 'model' },
    {
      kind: 'control',
      id: 'permission/change',
      method: 'setPermissionMode',
      value: 'acceptEdits'
    },
    {
      kind: 'control',
      id: 'flags/change',
      method: 'applyFlagSettings',
      value: {},
      selection: { settings: {} }
    }
  ]
  for (const control of controls) send(control)
  send({ kind: 'fork', id: 'fork-1', sessionId: 'parent', dir: '/tmp' })
  await vi.waitFor(() =>
    expect(
      frames.filter(
        frame =>
          frame['kind'] === 'control-error' ||
          frame['kind'] === 'control-result' ||
          frame['kind'] === 'fork-error'
      )
    ).toHaveLength(4)
  )
  expect(frames).toContainEqual({
    kind: 'control-error',
    id: 'model/change',
    message: controlError,
    error: { name: 'Error', message: controlError, stack: expect.any(String) }
  })
  expect(frames).toContainEqual({
    kind: 'fork-error',
    id: 'fork-1',
    message: forkError,
    error: { name: 'Error', message: forkError, stack: expect.any(String) }
  })
  const bundle = claude({ clientName: 'Hyper' }),
    keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'original' },
    tools: { hash: '', tools: [] }
  }).state
  const feed = (frame: unknown, dir: 'in' | 'out' = 'in') => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const entry = keeper.record.at(-1)
    if (entry?.kind !== 'bytes') throw new Error('missing entry')
    return bundle.agent.fold.apply(
      state,
      { ...entry, dir },
      {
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
      }
    ).out
  }
  for (const control of controls) feed(control, 'out')
  const replies = frames.filter(
    frame =>
      frame['kind'] === 'control-error' || frame['kind'] === 'control-result'
  )
  const output = replies.flatMap(frame => feed(frame))
  expect(output).toContainEqual({
    type: 'settings-result',
    commandId: 'change',
    result: {
      kind: 'refused',
      error: {
        name: 'Error',
        message: controlError,
        stack: expect.any(String)
      },
      failure: {
        code: 'claude-control-failed',
        kind,
        message: controlError,
        provider: 'claude',
        sessionId: 'session',
        raw: frames.find(frame => frame['kind'] === 'control-error')?.['error']
      }
    }
  })
  expect(output).toContainEqual({
    type: 'settings-result',
    result: {
      kind: 'applied',
      reported: { model: 'original', settings: { permission: 'accept-edits' } }
    }
  })
  expect(
    feed(frames.find(frame => frame['kind'] === 'fork-error'))
  ).toContainEqual({
    type: 'fork-result',
    commandId: 'fork-1',
    result: {
      refused: {
        code: 'fork-failed',
        message: forkError,
        kind: 'other',
        provider: 'claude',
        sessionId: 'session',
        raw: frames.find(frame => frame['kind'] === 'fork-error')?.['error']
      }
    }
  })
  send({ kind: 'close' })
})
