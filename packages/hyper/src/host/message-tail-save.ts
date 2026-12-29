import { setImmediate } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import type { MessageTailHead } from './message-tail-store.js'

type Operation =
  | ['value', number, unknown]
  | ['new', number, 'array' | 'object' | 'map' | 'set' | 'string']
  | ['chunk', number, string]
  | ['join', number]
  | ['put', number, number, number]

const chunkLength = 32 * 1024

/** Flatten a checkpoint so no single structured-clone message carries a large record. */
function* checkpointOperations(value: MessageTailHead): Generator<Operation> {
  let next = 0
  const objects = new WeakMap<object, number>()
  function* visit(value: unknown): Generator<Operation, number> {
    if (value !== null && typeof value === 'object') {
      const existing = objects.get(value)
      if (existing !== undefined) return existing
      const id = next++
      objects.set(value, id)
      if (value instanceof Map) {
        yield ['new', id, 'map']
        for (const [key, child] of value)
          yield ['put', id, yield* visit(key), yield* visit(child)]
      } else if (value instanceof Set) {
        yield ['new', id, 'set']
        for (const child of value) {
          const ref = yield* visit(child)
          yield ['put', id, ref, ref]
        }
      } else {
        yield ['new', id, Array.isArray(value) ? 'array' : 'object']
        for (const key in value)
          if (Object.hasOwn(value, key))
            yield [
              'put',
              id,
              yield* visit(key),
              yield* visit(Reflect.get(value, key))
            ]
      }
      return id
    }
    const id = next++
    if (typeof value === 'string' && value.length > chunkLength) {
      yield ['new', id, 'string']
      for (let offset = 0; offset < value.length; offset += chunkLength)
        yield ['chunk', id, value.slice(offset, offset + chunkLength)]
      yield ['join', id]
    } else yield ['value', id, value]
    return id
  }
  yield* visit(value)
}

// The worker reassembles one checkpoint at a time and transfers its encoded bytes.
const script = `
const { parentPort } = require('node:worker_threads')
const { serialize } = require('node:v8')
let refs = []
parentPort.on('message', operations => {
  if (operations === null) {
    const encoded = Uint8Array.from(serialize(refs[0]))
    refs = []
    parentPort.postMessage(encoded, [encoded.buffer])
    return
  }
  for (const [kind, id, a, b] of operations) {
    if (kind === 'value') refs[id] = a
    else if (kind === 'new')
      refs[id] = a === 'map' ? new Map() : a === 'set' ? new Set() : a === 'object' ? {} : []
    else if (kind === 'chunk') refs[id].push(a)
    else if (kind === 'join') refs[id] = refs[id].join('')
    else if (refs[id] instanceof Map) refs[id].set(refs[a], refs[b])
    else if (refs[id] instanceof Set) refs[id].add(refs[b])
    else Object.defineProperty(refs[id], refs[a], {
      value: refs[b], enumerable: true, writable: true, configurable: true
    })
  }
})
`

export const createMessageTailSaver = () => {
  const worker = new Worker(script, { eval: true })
  let termination: Promise<number> | undefined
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
    async encode(head: MessageTailHead, beforeBatch: () => Promise<void>) {
      await beforeBatch()
      let batch: Operation[] = []
      let size = 0
      for (const operation of checkpointOperations(head)) {
        if (failure !== undefined) throw failure
        batch.push(operation)
        const value = operation[2]
        size += typeof value === 'string' ? value.length : 0
        if (batch.length >= 128 || size >= chunkLength) {
          worker.postMessage(batch)
          batch = []
          size = 0
          await setImmediate()
          await beforeBatch()
        }
      }
      await beforeBatch()
      if (failure !== undefined) throw failure
      if (batch.length > 0) worker.postMessage(batch)
      pending = Promise.withResolvers<Uint8Array>()
      worker.postMessage(null)
      const result = await pending.promise
      pending = undefined
      return result
    },
    async close() {
      termination ??= worker.terminate()
      await termination
    }
  }
}
