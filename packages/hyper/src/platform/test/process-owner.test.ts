import { describe, expect, test } from 'vitest'
import {
  linuxStart,
  macosStart,
  mixedStart
} from '../../test/process-start-fixtures.js'
import { processOwnerSchema, processStartOf } from '../index.js'

const schema = processOwnerSchema({})
const windowsStart = { created: '134424526738193160' }

describe('processOwnerSchema', () => {
  test.each([
    ['macOS', macosStart(1_700_000_000_000)],
    ['Linux', linuxStart(42)],
    ['Windows', windowsStart]
  ])('a %s record round-trips with its start fields as written', (_, start) => {
    const record = { pid: 7, ...start }
    const parsed = schema.parse(record)
    expect(parsed).toEqual(record)
    expect(processStartOf(parsed)).toEqual(start)
  })

  test('a body mixing two shapes’ fields matches none', () => {
    expect(schema.safeParse({ pid: 7, ...mixedStart() }).success).toBe(false)
    expect(
      schema.safeParse({ pid: 7, ...macosStart(), ...windowsStart }).success
    ).toBe(false)
    expect(
      schema.safeParse({ pid: 7, ...linuxStart(), ...windowsStart }).success
    ).toBe(false)
    expect(schema.safeParse({ pid: 7, created: 'not-digits' }).success).toBe(
      false
    )
  })
})
