import { serialize } from 'node:v8'
import { markAsUntransferable } from 'node:worker_threads'
import { expect, onTestFinished, test } from 'vitest'
import { createMessageTailSaver } from '../message-tail-save.js'

// Electron hands out SQLite BLOBs whose memory can't move to another thread.
test('a checkpoint whose bytes cannot be transferred is decoded from a copy', async () => {
  const saver = createMessageTailSaver()
  onTestFinished(() => saver.close())
  const pause = async () => {}
  const value = {
    list: [1, 'x'.repeat(40000)],
    map: new Map([['a', { b: 2 }]])
  }
  const bytes = Uint8Array.from(await saver.encode(value, pause))
  markAsUntransferable(bytes.buffer)
  const decoded = await saver.decode<typeof value>(bytes, pause, () => () => {})
  expect(serialize(decoded).equals(serialize(value))).toBe(true)
  expect(bytes.byteLength).toBeGreaterThan(0)
})

test('after one refused transfer, later checkpoints are copied without trying again', async () => {
  const saver = createMessageTailSaver()
  onTestFinished(() => saver.close())
  const pause = async () => {}
  const first = Uint8Array.from(await saver.encode({ a: 'first' }, pause))
  markAsUntransferable(first.buffer)
  expect(await saver.decode(first, pause, () => () => {})).toEqual({
    a: 'first'
  })
  // This one could be transferred, which would detach it; a copy leaves it.
  const second = Uint8Array.from(await saver.encode({ b: 'second' }, pause))
  expect(await saver.decode(second, pause, () => () => {})).toEqual({
    b: 'second'
  })
  expect(second.byteLength).toBeGreaterThan(0)
})
