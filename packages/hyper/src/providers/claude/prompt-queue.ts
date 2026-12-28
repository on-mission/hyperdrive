import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

export type PromptQueue = {
  items: SDKUserMessage[]
  waiters: Array<(message: SDKUserMessage | null) => void>
  closed: boolean
  push: (message: SDKUserMessage) => boolean
  close: () => void
  take: () => Promise<SDKUserMessage | null>
}

export const promptQueue = (): PromptQueue => {
  const queue: PromptQueue = {
    items: [],
    waiters: [],
    closed: false,
    push(message) {
      if (queue.closed) return false
      const waiter = queue.waiters.shift()
      if (waiter !== undefined) {
        waiter(message)
        return true
      }
      queue.items.push(message)
      return true
    },
    close() {
      if (queue.closed) return
      queue.closed = true
      const waiters = queue.waiters.splice(0, queue.waiters.length)
      for (const waiter of waiters) waiter(null)
    },
    take() {
      if (queue.items.length > 0) {
        return Promise.resolve(queue.items.shift() ?? null)
      }
      if (queue.closed) return Promise.resolve(null)
      return new Promise(resolve => {
        queue.waiters.push(resolve)
      })
    }
  }
  return queue
}

export const messageIterable = (
  queue: PromptQueue
): AsyncIterable<SDKUserMessage> => ({
  [Symbol.asyncIterator]() {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> =>
        queue
          .take()
          .then(value =>
            value === null
              ? { done: true, value: undefined }
              : { done: false, value }
          )
    }
  }
})
