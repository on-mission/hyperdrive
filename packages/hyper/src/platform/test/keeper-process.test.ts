import { describe, expect, it } from 'vitest'
import type { ProcessStart } from '../../keeper/protocol.gen.js'
import { keeperChildOf, processView, sameStart } from '../keeper-process.js'

const windows: ProcessStart = { type: 'windows', created: '133800000000000000' }
const linux: ProcessStart = { type: 'linux', bootId: 'boot', ticks: '42' }

describe('Keeper child identity by operating system', () => {
  it('has a process group exactly where the start says Unix', () => {
    expect(keeperChildOf({ pid: 7, pgid: 7, startedAt: linux })).toEqual({
      pid: 7,
      pgid: 7,
      startedAt: linux
    })
    expect(keeperChildOf({ pid: 8, pgid: null, startedAt: windows })).toEqual({
      pid: 8,
      pgid: null,
      startedAt: windows
    })
    expect(() =>
      keeperChildOf({ pid: 8, pgid: null, startedAt: linux })
    ).toThrow()
    expect(() =>
      keeperChildOf({ pid: 8, pgid: 8, startedAt: windows })
    ).toThrow()
  })

  it('compares Windows starts and views them floored to whole microseconds', () => {
    expect(sameStart(windows, { ...windows })).toBe(true)
    expect(sameStart(windows, { type: 'windows', created: '1' })).toBe(false)
    expect(sameStart(windows, linux)).toBe(false)
    expect(processView({ pid: 8, pgid: null, startedAt: windows })).toEqual({
      pid: 8,
      created: '133800000000000000'
    })
    expect(
      processView({
        pid: 8,
        pgid: null,
        startedAt: { type: 'windows', created: '134424526738193169' }
      })
    ).toEqual({ pid: 8, created: '134424526738193160' })
  })
})
