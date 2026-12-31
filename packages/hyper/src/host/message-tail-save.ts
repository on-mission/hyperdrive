import { Worker } from 'node:worker_threads'
import {
  applyOperations,
  checkpointOperations,
  chunkLength,
  type Operation
} from './checkpoint-operations.js'
import { messageTailWorker } from './message-tail-worker.gen.js'
import { backgroundTurn, type ForegroundRead } from './time-slice.js'

type DecodeBatch = { batch: Operation[]; done: boolean }

export const createMessageTailSaver = () => {
  const worker = new Worker(messageTailWorker, { eval: true })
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
  // Some buffers can't move to another thread: Electron's SQLite BLOBs live
  // outside its memory cage, and Node marks some untransferable. After the
  // first refusal every request sends a copy, without trying again.
  let copyBuffers = false
  const post = (message: unknown, transfer: ArrayBuffer[]) => {
    if (copyBuffers || transfer.length === 0) {
      worker.postMessage(message)
      return
    }
    try {
      worker.postMessage(message, transfer)
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'DataCloneError')
        throw error
      copyBuffers = true
      worker.postMessage(message)
    }
  }
  const request = async (message: unknown, transfer: ArrayBuffer[] = []) => {
    if (failure !== undefined) throw failure
    pending = Promise.withResolvers<Uint8Array | DecodeBatch>()
    try {
      post(message, transfer)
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
