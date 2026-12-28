import { expect, test } from 'vitest'
import { decodeJsonLines } from '../../../keeper/json-lines.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'

const incarnation = 'fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
function entry(bytes: Uint8Array, seq: number): RecordEntry {
  return {
    kind: 'bytes',
    stamp: { seq, formatVersion: 1, wallMs: 0, monoMs: 0 },
    dir: 'in',
    connection,
    opId: null,
    bytes
  }
}
function context(seq: number): FoldContext {
  return {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq,
      byteOffset
    })
  }
}

test('split UTF-8 retains the original message start anchor', () => {
  const bytes = Buffer.from('{"text":"café"}\n')
  const split = bytes.indexOf(0xc3) + 1
  const state = { bytes: [], anchor: null }
  expect(
    decodeJsonLines(state, entry(bytes.subarray(0, split), 4), context(4))
  ).toEqual([])
  expect(
    decodeJsonLines(state, entry(bytes.subarray(split), 5), context(5))
  ).toEqual([
    {
      anchor: { incarnation, connection, dir: 'in', seq: 4, byteOffset: 0 },
      replayFrom: { seq: 6, byteOffset: 0 },
      value: { text: 'café' }
    }
  ])
})
