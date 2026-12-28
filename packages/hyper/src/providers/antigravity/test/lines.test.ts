import { expect, test } from 'vitest'
import { AntigravityLines } from '../lines.js'

test('retains exact partial UTF-8 bytes across a checkpoint and completes multiple records', () => {
  const bytes = Buffer.from('{"text":"🐈"}\n{"x":1}\npartial')
  const split = bytes.indexOf(Buffer.from('🐈')) + 2
  const first = new AntigravityLines()
  expect(first.push(bytes.subarray(0, split))).toEqual([])
  const saved = first.pending()
  const restored = new AntigravityLines(saved)
  expect(
    restored.push(bytes.subarray(split)).map(line => line.toString())
  ).toEqual(['{"text":"🐈"}', '{"x":1}'])
  expect(Buffer.from(restored.pending()).toString()).toBe('partial')
  saved.fill(0)
  expect(Buffer.from(first.pending())).toEqual(bytes.subarray(0, split))
})
