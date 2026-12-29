import type { FoldContext } from '../providers/contract.js'
import type { MessageAnchor, RecordEntry } from './record.js'

/** The byte-level start position survives fragmented UTF-8 and replay. */
export type DecoderState = {
  bytes: number[]
  anchor: MessageAnchor | null
}

/** One decoded line and where it begins in the record. */
export type JsonLine = {
  readonly anchor: MessageAnchor
  readonly value: unknown
  readonly replayFrom: { seq: number; byteOffset: number }
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
const replacementUtf8 = new TextDecoder('utf-8')

const lineValue = (bytes: Uint8Array): unknown => {
  let text: string
  try {
    try {
      text = utf8.decode(bytes)
    } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause
      return replacementUtf8.decode(bytes)
    }
  } catch (cause) {
    throw new Error(
      `The runtime could not decode a ${bytes.byteLength}-byte harness frame: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    )
  }
  if (text.trim() === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** Decode JSON lines, preserving malformed lines as text at their original anchors. */
export function decodeJsonLines(
  state: DecoderState,
  entry: RecordEntry,
  context: FoldContext,
  direction: 'in' | 'out' = 'in',
  connection = 'stdio#0'
): readonly JsonLine[] {
  if (
    direction === 'in' &&
    (entry.kind === 'connection-closed' ||
      entry.kind === 'connection-broken') &&
    entry.connection === connection
  ) {
    const anchor = state.anchor
    const bytes = state.bytes
    state.bytes = []
    state.anchor = null
    const value =
      anchor === null ? undefined : lineValue(Uint8Array.from(bytes))
    return value === undefined || anchor === null
      ? []
      : [
          {
            anchor,
            value,
            replayFrom: { seq: entry.stamp.seq + 1, byteOffset: 0 }
          }
        ]
  }
  if (
    entry.kind !== 'bytes' ||
    entry.dir !== direction ||
    entry.connection !== connection
  )
    return []
  const messages: JsonLine[] = []
  let offset = context.startByte
  while (offset < entry.bytes.length) {
    state.anchor ??= context.anchorAt(offset)
    const newline = entry.bytes.indexOf(10, offset)
    const end = newline === -1 ? entry.bytes.length : newline
    const part = entry.bytes.subarray(offset, end)
    if (newline === -1 || state.bytes.length > 0) {
      for (let index = offset; index < end; index++) {
        const byte = entry.bytes[index]
        if (byte !== undefined) state.bytes.push(byte)
      }
    }
    if (newline !== -1) {
      const anchor = state.anchor
      let bytes = part
      if (state.bytes.length > 0) {
        bytes = new Uint8Array(state.bytes.length)
        bytes.set(state.bytes)
      }
      state.bytes = []
      state.anchor = null
      const value = lineValue(bytes)
      if (value !== undefined)
        messages.push({
          anchor,
          replayFrom:
            newline + 1 === entry.bytes.length
              ? { seq: entry.stamp.seq + 1, byteOffset: 0 }
              : { seq: entry.stamp.seq, byteOffset: newline + 1 },
          value
        })
    }
    offset = end + 1
  }
  return messages
}
