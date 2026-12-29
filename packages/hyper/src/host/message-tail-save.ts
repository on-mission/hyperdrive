import { setImmediate } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import type { MessageTailHead } from './message-tail-store.js'

// Keep encoding off the host loop. A worker can use
// the same on-disk cache format in source checkouts and built packages.
const script = `
const { parentPort } = require('node:worker_threads')
const { serialize } = require('node:v8')
let head
let outputChunks = []
parentPort.on('message', ({ initial, path, items, tool, output }) => {
  if (initial) { head = initial; return }
  if (tool !== undefined) {
    const [key, start] = tool
    head.checkpoint.projection.tools.set(key, { start, output: [] })
    return
  }
  if (output !== undefined) {
    const [key, chunk, done] = output
    outputChunks.push(chunk)
    if (done) {
      head.checkpoint.projection.tools.get(key).output.push(outputChunks.join(''))
      outputChunks = []
    }
    return
  }
  if (path) {
    const collection = path.reduce((value, key) => value[key], head)
    for (const item of items)
      if (collection instanceof Map) collection.set(item[0], item[1])
      else collection.add(item)
    return
  }
  const value = Uint8Array.from(serialize(head))
  head = undefined
  parentPort.postMessage(value, [value.buffer])
})
`

export const createMessageTailSaver = () => {
  const worker = new Worker(script, { eval: true })
  let failure: Error | undefined
  let pending: PromiseWithResolvers<Uint8Array> | undefined
  worker.on('message', value => pending?.resolve(value))
  const fail = (error: Error) => {
    failure ??= error
    pending?.reject(error)
  }
  worker.on('error', fail)
  worker.on('exit', () =>
    fail(new Error('The message checkpoint worker exited.'))
  )

  return {
    async encode(head: MessageTailHead, assertOpen: () => void) {
      if (failure !== undefined) throw failure
      const { checkpoint } = head
      const { projection, order } = checkpoint
      worker.postMessage({
        initial: {
          ...head,
          checkpoint: {
            ...checkpoint,
            projection: {
              ...projection,
              tools: new Map(),
              stoppedTools: new Set(),
              compactions: new Map(),
              finishedCompactions: new Set(),
              starts: new Map(),
              handoffs: new Map()
            },
            order: { ...order, open: new Map(), sent: new Set() },
            quit: new Map(),
            usageProviders: new Map()
          }
        }
      })
      const collections = [
        [['projection', 'stoppedTools'], projection.stoppedTools],
        [['projection', 'compactions'], projection.compactions],
        [['projection', 'finishedCompactions'], projection.finishedCompactions],
        [['projection', 'starts'], projection.starts],
        [['projection', 'handoffs'], projection.handoffs],
        [['order', 'open'], order.open],
        [['order', 'sent'], order.sent],
        [['quit'], checkpoint.quit],
        [['usageProviders'], checkpoint.usageProviders]
      ] as const
      let sent = 0
      for (const [key, tool] of projection.tools) {
        worker.postMessage({ tool: [key, tool.start] })
        for (const text of tool.output) {
          for (
            let offset = 0;
            offset < Math.max(1, text.length);
            offset += 64 * 1024
          ) {
            const chunk = text.slice(offset, offset + 64 * 1024)
            worker.postMessage({
              output: [key, chunk, offset + chunk.length === text.length]
            })
            if (++sent % 8 === 0) {
              await setImmediate()
              assertOpen()
              if (failure !== undefined) throw failure
            }
          }
        }
      }
      for (const [path, collection] of collections) {
        let items: unknown[] = []
        for (const item of collection) {
          items.push(item)
          if (items.length === 64) {
            worker.postMessage({ path: ['checkpoint', ...path], items })
            items = []
            await setImmediate()
            assertOpen()
            if (failure !== undefined) throw failure
          }
        }
        if (items.length > 0)
          worker.postMessage({ path: ['checkpoint', ...path], items })
      }
      assertOpen()
      if (failure !== undefined) throw failure
      pending = Promise.withResolvers<Uint8Array>()
      worker.postMessage({})
      const value = await pending.promise
      pending = undefined
      return value
    },
    async close() {
      await worker.terminate()
    }
  }
}
