import { constants } from 'node:buffer'
import { expect, test } from 'vitest'
import { createLineReader } from '../frame.js'

test('a long line read in small pieces comes out whole', () => {
  const reader = createLineReader()
  const line = 'x'.repeat(20_000_000)
  const piece = 64 * 1024
  const lines: string[] = []
  for (const start of Array.from(
    { length: Math.ceil(line.length / piece) },
    (_, index) => index * piece
  )) {
    const read = reader.push(line.slice(start, start + piece))
    lines.push(...read)
  }
  const last = reader.push('\r\nnext\nhalf')
  expect(last.map(text => text.length)).toEqual([20_000_000, 4])
  expect(lines).toEqual([])
  expect(reader.rest()).toBe('half')
})
