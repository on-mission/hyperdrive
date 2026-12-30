import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'
import { serveCursorWorker } from '../worker-stdio.js'

/** Recorded from @cursor/sdk 1.5.5 probe: Agent.resume(fakeId) in a scratch cwd. */
const recordedResumeNotFound = (
  agentId = 'cursor-probe-fake-agent-id-00000000'
) => {
  const error = new Error(`Agent ${agentId} not found`) as Error & {
    code: string
    isRetryable: boolean
    operation: string
    toJSON: () => Record<string, unknown>
  }
  error.name = 'AgentNotFoundError'
  error.code = 'agent_not_found'
  error.isRetryable = false
  error.operation = 'Agent.resume'
  error.toJSON = () => ({
    name: 'AgentNotFoundError',
    message: error.message,
    code: 'agent_not_found',
    isRetryable: false,
    operation: 'Agent.resume'
  })
  return error
}

const readFrames = (stdout: PassThrough) => {
  const frames: Array<Record<string, unknown>> = []
  let buffer = ''
  stdout.on('data', chunk => {
    buffer += String(chunk)
    let end = buffer.indexOf('\n')
    while (end >= 0) {
      frames.push(JSON.parse(buffer.slice(0, end)) as Record<string, unknown>)
      buffer = buffer.slice(end + 1)
      end = buffer.indexOf('\n')
    }
  })
  return frames
}

test('recorded AgentNotFoundError from the SDK probe maps to resume-status missing on open', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames = readFrames(stdout)
  const vendorSessionId = 'cursor-probe-fake-agent-id-00000000'
  const probeError = recordedResumeNotFound(vendorSessionId)
  serveCursorWorker({
    stdin,
    stdout,
    sdk: {
      Cursor: { models: { list: async () => [] } },
      Agent: {
        create: async () => {
          throw new Error('unexpected create')
        },
        resume: async () => {
          throw probeError
        },
        disposeLocalStores: async () => {}
      },
      RateLimitError: class extends Error {},
      AuthenticationError: class extends Error {}
    } as never
  })
  stdin.write(
    `${JSON.stringify({
      kind: 'open',
      sessionKey: 's',
      cwd: '/w',
      modelId: 'composer-2.5',
      vendorSessionId
    })}\n`
  )
  await vi.waitFor(() =>
    expect(frames.some(frame => frame['kind'] === 'resume-status')).toBe(true)
  )
  expect(frames).toContainEqual({
    kind: 'resume-status',
    status: 'missing',
    code: 'agent_not_found',
    message: probeError.message,
    error: expect.objectContaining({
      raw: expect.objectContaining({
        code: 'agent_not_found',
        message: probeError.message,
        stack: probeError.stack,
        isRetryable: false,
        operation: 'Agent.resume'
      })
    })
  })
  expect(frames.some(frame => frame['kind'] === 'opened')).toBe(false)
  expect(frames.some(frame => frame['kind'] === 'error')).toBe(false)
})

test('fold reports missing when the worker emits resume-status after recorded AgentNotFoundError', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const vendorSessionId = 'fixture-agent-1'
  const { state } = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'composer-2.5', folder: '/work' },
    tools: { hash: '', tools: [] },
    resume: { vendorSessionId },
    body: null
  })
  const keeper = new FakeKeeper()
  const evidence = recordedResumeNotFound(vendorSessionId)
  const raw = { ...evidence.toJSON(), stack: evidence.stack }
  keeper.inbound(
    `${JSON.stringify({
      kind: 'resume-status',
      status: 'missing',
      code: 'agent_not_found',
      message: evidence.message,
      error: { ...raw, raw }
    })}\n`
  )
  const entry = keeper.record.at(-1)
  if (entry === undefined) throw new Error('missing keeper entry')
  const out = bundle.agent.fold.apply(state, entry, {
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
  expect(out).toContainEqual({
    type: 'resume-status',
    status: 'missing',
    failure: {
      code: 'resume-target-missing',
      message: `Agent ${vendorSessionId} not found`,
      detail: { vendorCode: 'agent_not_found' },
      vendorCode: 'agent_not_found',
      kind: 'conversation-missing',
      provider: 'cursor',
      sessionId: 'session',
      raw
    }
  })
  expect(out.some(item => item.type === 'problem')).toBe(false)
})
