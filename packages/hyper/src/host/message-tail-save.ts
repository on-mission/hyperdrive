import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { backgroundTurn, type ForegroundRead } from './time-slice.js'

type Operation =
  | ['value', number, unknown]
  | ['new', number, 'array' | 'object' | 'map' | 'set' | 'string']
  | ['chunk', number, string]
  | ['join', number]
  | ['put', number, number, number]

const chunkLength = 32 * 1024

/** Flatten a checkpoint so no single structured-clone message carries a large record. */
function* checkpointOperations(value: unknown): Generator<Operation> {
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

function applyOperations(refs: unknown[], operations: Operation[]): void {
  for (const [kind, id, a, b] of operations) {
    const ref = refs[id]
    if (kind === 'value') refs[id] = a
    else if (kind === 'new')
      refs[id] =
        a === 'map'
          ? new Map()
          : a === 'set'
            ? new Set()
            : a === 'object'
              ? {}
              : a === 'array'
                ? []
                : ''
    else if (kind === 'chunk') refs[id] = String(ref) + a
    else if (kind === 'put') {
      if (ref instanceof Map) ref.set(refs[a], refs[b])
      else if (ref instanceof Set) ref.add(refs[a])
      else
        Object.defineProperty(ref, refs[a] as PropertyKey, {
          value: refs[b],
          enumerable: true,
          writable: true,
          configurable: true
        })
    }
  }
}

const workerModule = (file: string): string => {
  const js = new URL(`${file}.js`, import.meta.url)
  return (existsSync(js) ? js : new URL(`${file}.ts`, import.meta.url)).href
}

// The same worker handles exceptional values without a large structured clone.
const script = `
const { parentPort } = require('node:worker_threads')
const { serialize, deserialize } = require('node:v8')
const { createHash } = require('node:crypto')
const chunkLength = ${chunkLength}
const applyOperations = ${applyOperations.toString()}
const checkpointOperations = ${checkpointOperations.toString()}
let refs = []
let output
let raw
const sendBytes = value => {
  const encoded = Uint8Array.from(serialize(value))
  parentPort.postMessage(encoded, [encoded.buffer])
}
const next = () => {
  const batch = []
  let size = 0
  while (batch.length < 128 && size < chunkLength) {
    const item = output.next()
    if (item.done) {
      output = undefined
      parentPort.postMessage({ batch, done: true })
      return
    }
    batch.push(item.value)
    if (typeof item.value[2] === 'string') size += item.value[2].length
  }
  parentPort.postMessage({ batch, done: false })
}
parentPort.on('message', async input => {
  try {
    if (input === null) {
      sendBytes(refs[0])
      refs = []
    } else if (Array.isArray(input)) {
      applyOperations(refs, input)
    } else if (input.decode !== undefined) {
      output = checkpointOperations(deserialize(input.decode))
      next()
    } else if (input.next) next()
    else {
      if (raw?.file !== input.file || raw.position !== input.position) {
        const { DatabaseSync } = require('node:sqlite')
        const { RawHistoryCodec } = await import(${JSON.stringify(workerModule('raw-history-codec'))})
        const { decodeSavedValue } = await import(${JSON.stringify(workerModule('saved-value'))})
        const store = new DatabaseSync(input.file, { readOnly: true })
        try {
          const saved = store.prepare('SELECT value,codec FROM history_raw WHERE position = ?').get(input.position)
          if (!saved) throw new Error('Missing raw source row.')
          raw = {
            file: input.file,
            position: input.position,
            frames: decodeSavedValue(saved.codec === 0 ? saved.value : new RawHistoryCodec(store).decode(saved.value, saved.codec))
          }
        } finally {
          store.close()
        }
      }
      const saved = raw.frames[input.offset]
      const id = 'event-' + createHash('sha256').update(input.incarnation + '/raw/' + saved.key).digest('hex')
      if (id !== input.entry.id) throw new Error('Raw source identity changed.')
      sendBytes({ ...input.entry, at: saved.at, ...(saved.label === undefined ? {} : { label: saved.label }), frame: saved.frame })
    }
  } catch (error) {
    parentPort.postMessage({ error: String(error) })
  }
})
`

type DecodeBatch = { batch: Operation[]; done: boolean }

export const createMessageTailSaver = () => {
  const worker = new Worker(script, { eval: true })
  let termination: Promise<number> | undefined
  let failure: Error | undefined
  let pending: PromiseWithResolvers<Uint8Array | DecodeBatch> | undefined
  worker.on('message', value => {
    if (typeof value?.error === 'string')
      pending?.reject(new Error(value.error))
    else pending?.resolve(value)
  })
  const fail = (error: Error) => {
    failure ??= error
    pending?.reject(error)
  }
  worker.on('error', fail)
  worker.on('exit', () =>
    fail(new Error('The message checkpoint worker exited.'))
  )
  const request = async (message: unknown, transfer: ArrayBuffer[] = []) => {
    if (failure !== undefined) throw failure
    pending = Promise.withResolvers<Uint8Array | DecodeBatch>()
    worker.postMessage(message, transfer)
    try {
      return await pending.promise
    } finally {
      pending = undefined
    }
  }

  return {
    async encode(head: unknown, beforeBatch: () => Promise<void>) {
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
          await backgroundTurn()
          await beforeBatch()
        }
      }
      await beforeBatch()
      if (failure !== undefined) throw failure
      if (batch.length > 0) worker.postMessage(batch)
      return (await request(null)) as Uint8Array
    },
    async encodeRaw(
      file: string,
      position: number,
      offset: number,
      incarnation: string,
      entry: unknown
    ): Promise<Uint8Array> {
      return (await request({
        file,
        position,
        offset,
        incarnation,
        entry
      })) as Uint8Array
    },
    async decode<T>(
      bytes: Uint8Array,
      pause: () => Promise<void>,
      away: ForegroundRead['away']
    ): Promise<T> {
      const ask = async (message: unknown, transfer?: ArrayBuffer[]) => {
        const back = away()
        const part = (await request(message, transfer)) as DecodeBatch
        back()
        return part
      }
      // The source is owned by this read. Transfer it without another BLOB copy.
      const buffer = bytes.buffer as ArrayBuffer
      let part = await ask({ decode: bytes }, [buffer])
      const refs: unknown[] = []
      for (;;) {
        await pause()
        applyOperations(refs, part.batch)
        if (part.done) return refs[0] as T
        part = await ask({ next: true })
      }
    },
    async close() {
      termination ??= worker.terminate()
      await termination
    }
  }
}
