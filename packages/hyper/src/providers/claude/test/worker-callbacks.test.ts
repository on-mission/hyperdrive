import { describe, expect, it } from 'vitest'
import {
  type ClaudeWorkerCallbackFrame,
  createClaudeWorkerCallbacks
} from '../worker-callbacks.js'

describe('Claude worker callback correlation', () => {
  it('routes out-of-order answers only to the original callback', async () => {
    const frames: ClaudeWorkerCallbackFrame[] = []
    const callbacks = createClaudeWorkerCallbacks(frame => frames.push(frame))
    const signal = new AbortController().signal
    const first = callbacks.call('1', 'permission', { tool: 'Read' }, signal)
    const second = callbacks.call('2', 'host-tool', { value: 2 }, signal)
    expect(frames).toHaveLength(2)
    expect(
      callbacks.answer({ kind: 'callback-result', id: '2', result: 'second' })
    ).toBe(true)
    expect(
      callbacks.answer({ kind: 'callback-result', id: '1', result: 'first' })
    ).toBe(true)
    await expect(first).resolves.toBe('first')
    await expect(second).resolves.toBe('second')
    expect(
      callbacks.answer({ kind: 'callback-result', id: '1', result: 'again' })
    ).toBe(false)
    await expect(
      callbacks.call('1', 'permission', {}, signal)
    ).rejects.toThrow()
  })
})
