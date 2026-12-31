// The worker behind message-tail-save.ts. It is not loaded from this file: an
// app can bundle Hyper into one file, so scripts/build-tail-worker.mjs bundles
// this with everything it imports into message-tail-worker.gen.ts.
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { deserialize, serialize } from 'node:v8'
import { parentPort } from 'node:worker_threads'
import {
  applyOperations,
  checkpointOperations,
  chunkLength,
  type Operation
} from './checkpoint-operations.js'
import { RawHistoryCodec } from './raw-history-codec.js'
import { decodeSavedValue } from './saved-value.js'

type RawSource = { file: string; position: number }
type Input =
  | null
  | Operation[]
  | { decode: Uint8Array }
  | { next: true }
  | (RawSource & {
      offset: number
      incarnation: string
      entry: { id: string }
    })
type Frame = { key: string; at: number; label?: unknown; frame: unknown }

const port = parentPort!
let refs: unknown[] = []
let output: Generator<Operation> | undefined
let raw: (RawSource & { frames: Frame[] }) | undefined

const sendBytes = (value: unknown): void => {
  const encoded = Uint8Array.from(serialize(value))
  port.postMessage(encoded, [encoded.buffer])
}

const next = (): void => {
  const batch: Operation[] = []
  let size = 0
  while (batch.length < 128 && size < chunkLength) {
    const item = output!.next()
    if (item.done) {
      output = undefined
      port.postMessage({ batch, done: true })
      return
    }
    batch.push(item.value)
    if (typeof item.value[2] === 'string') size += item.value[2].length
  }
  port.postMessage({ batch, done: false })
}

const readFrames = ({ file, position }: RawSource): Frame[] => {
  // The host can be writing this store. Wait for its lock as the host does.
  const store = new DatabaseSync(file, { readOnly: true, timeout: 1_000 })
  try {
    const saved = store
      .prepare('SELECT value,codec FROM history_raw WHERE position = ?')
      .get(position)
    if (saved === undefined) throw new Error('Missing raw source row.')
    const value = saved['value'] as Uint8Array
    return decodeSavedValue(
      saved['codec'] === 0
        ? value
        : new RawHistoryCodec(store).decode(value, saved['codec'])
    ) as Frame[]
  } finally {
    store.close()
  }
}

port.on('message', (input: Input) => {
  try {
    if (input === null) {
      sendBytes(refs[0])
      refs = []
    } else if (Array.isArray(input)) {
      applyOperations(refs, input)
    } else if ('decode' in input) {
      output = checkpointOperations(deserialize(input.decode))
      next()
    } else if ('next' in input) next()
    else {
      const { file, position } = input
      if (raw?.file !== file || raw.position !== position)
        raw = { file, position, frames: readFrames(input) }
      const saved = raw.frames[input.offset]!
      const id = `event-${createHash('sha256').update(`${input.incarnation}/raw/${saved.key}`).digest('hex')}`
      if (id !== input.entry.id) throw new Error('Raw source identity changed.')
      sendBytes({
        ...input.entry,
        at: saved.at,
        ...(saved.label === undefined ? {} : { label: saved.label }),
        frame: saved.frame
      })
    }
  } catch (error) {
    port.postMessage({ error: String(error) })
  }
})
