import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { createSend } from '../send/send.js'

test('a prompt whose send was overtaken by a Stop is refused, and the Stop keeps its hold', async () => {
  const agentStarted = Promise.withResolvers<{ ok: true }>()
  const releaseHeldQueue = vi.fn()
  const live = {
    ready: true,
    store: { deferredResult: () => undefined }
  }
  const { send } = createSend({
    files: {} as never,
    gates: { isChanging: () => false } as never,
    lifecycle: {
      signal: () => new AbortController().signal,
      phase: () => 'open',
      ownsFolder: () => true,
      acceptsCommands: () => true
    } as never,
    roster: { get: () => live } as never,
    receipts: {} as never,
    steers: {} as never,
    interactiveRequest: (() => undefined) as never,
    ensureAgent: () => agentStarted.promise as never,
    restart: (async () => undefined) as never,
    resend: (async () => undefined) as never,
    releaseHeldQueue,
    goalReplies: new Map()
  })
  let stopped = false
  const sent = send({
    sessionId: 'session' as SessionId,
    id: 'late',
    command: { type: 'prompt', text: 'hello' },
    stopRequested: () => stopped
  })
  // The Stop comes while the agent is still starting.
  stopped = true
  agentStarted.resolve({ ok: true })
  await expect(sent).resolves.toMatchObject({
    delivery: 'not-written',
    refused: { code: 'cancelled' }
  })
  expect(releaseHeldQueue).not.toHaveBeenCalled()
})
