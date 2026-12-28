import { serialize } from 'node:v8'
import { expect, test } from 'vitest'
import { decodeSavedValue, encodeSavedValue } from '../saved-value.js'

test('recognizes legacy V8 and both lanes of the portable envelope', () => {
  const data = { wording: 'a\ud800b', null: null }
  expect(decodeSavedValue(serialize(data))).toEqual(data)
  const portable = (lane: number, value: unknown) =>
    Buffer.concat([
      Buffer.from([72, 89, 80, 74, 1, lane]),
      Buffer.from(JSON.stringify(value))
    ])
  expect(
    decodeSavedValue(portable(0, { ...data, $hyper: ['undefined', null] }))
  ).toEqual({
    ...data,
    $hyper: ['undefined', null]
  })
  expect(
    decodeSavedValue(
      portable(1, {
        bytes: { $hyper: ['bytes', 'AP8='] },
        missing: { $hyper: ['undefined', null] },
        map: { $hyper: ['map', [['x', { $hyper: ['set', [1, 2]] }]]] },
        escaped: { $hyper: ['object', [['$hyper', ['undefined', null]]]] }
      })
    )
  ).toStrictEqual({
    bytes: Uint8Array.of(0, 255),
    missing: undefined,
    map: new Map([['x', new Set([1, 2])]]),
    escaped: { $hyper: ['undefined', null] }
  })
})

test('portable writes preserve tagged data, ordinary JSON, and by-value repeats', () => {
  const shared = { state: 'ready' }
  const offset = Uint8Array.of(37, 0, 255, 37).subarray(1, 3)
  const problem = new Error('outer', { cause: new Error('inner') })
  const source = {
    left: shared,
    right: shared,
    wire: offset,
    buffer: Buffer.from([0, 255]),
    absent: undefined,
    map: new Map([['set', new Set(['one', 'two'])]]),
    date: new Date('2001-02-03T04:05:06.000Z'),
    bigint: 2n ** 80n,
    distinct: [-0, NaN, Infinity, -Infinity, null],
    problem,
    escaped: { $hyper: ['undefined', null] },
    text: '\ud800'
  }
  const decoded = decodeSavedValue(encodeSavedValue(source))
  expect(decoded).toEqual(source)
  expect(decoded).toMatchObject({
    problem: {
      message: 'outer',
      stack: problem.stack,
      cause: { message: 'inner' }
    }
  })
  expect(Object.hasOwn(decoded as object, 'absent')).toBe(true)
  expect(Object.is((decoded as typeof source).distinct[0], -0)).toBe(true)
  expect((decoded as typeof source).left).not.toBe(
    (decoded as typeof source).right
  )
  expect(encodeSavedValue({ model: 'fixture' })[5]).toBe(0)
  const cycle: { self?: unknown } = {}
  cycle.self = cycle
  expect(() => encodeSavedValue(cycle)).toThrow('circular')
  expect(() => encodeSavedValue({ value() {} })).toThrow('function')
})

test('invalid UTF-8 in a portable JSON string is a decode error', () => {
  const invalid = Buffer.from([72, 89, 80, 74, 1, 0, 34, 255, 34])
  expect(() => decodeSavedValue(invalid)).toThrow('utf-8')
})
