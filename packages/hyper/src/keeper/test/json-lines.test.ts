import { expect, test, vi } from 'vitest'
import { antigravity, claude, codex, cursor } from '../../index.js'
import {
  type DeclaredToolSet,
  type DecoderState,
  decodeJsonLines,
  type FoldContext,
  type JsonValue,
  type Provider,
  type RecordEntry,
  type SessionId,
  sourceKey
} from '../../provider.js'
import { incarnation, stdio } from '../../test/fake-keeper.js'

const tools: DeclaredToolSet = { tools: [], hash: 'empty' }
const start = {
  nodeBinary: process.execPath,
  mode: 'new' as const,
  sessionId: 'warnings' as SessionId,
  incarnation,
  settings: {},
  folder: '/',
  tools
}

const fold = (provider: Provider) => {
  let { state } = provider.agent.fold.initial(start)
  return (entry: RecordEntry, context: FoldContext) => {
    const result = provider.agent.fold.apply(state, entry, context)
    state = result.state
    return result.out
  }
}

const warning = Buffer.from('warning before\n')
const invalidUtf8 = Buffer.concat([
  Buffer.from('{"looks":"valid '),
  Buffer.from([0xc3, 0x28]),
  Buffer.from('"}\n')
])
const asJsonLine = (value: JsonValue) =>
  Buffer.from(`${JSON.stringify(value)}\n`)

const fixture = (message: (id: number) => JsonValue) => {
  const parts = [
    { bytes: warning, raw: 'warning before' },
    { bytes: asJsonLine(message(1)) },
    { bytes: Buffer.from('warning between\n'), raw: 'warning between' },
    { bytes: invalidUtf8, raw: '{"looks":"valid �("}' },
    { bytes: asJsonLine(null), raw: null },
    { bytes: asJsonLine([1, 'two']), raw: [1, 'two'] },
    { bytes: asJsonLine(42), raw: 42 },
    { bytes: asJsonLine('quoted'), raw: 'quoted' },
    { bytes: Buffer.from('true\n'), raw: true },
    // A warning interrupted a JSON message on the wire. The two broken lines
    // must remain visible independently, and neither can corrupt the next frame.
    {
      bytes: Buffer.from('{"partial":"warning inside\n'),
      raw: '{"partial":"warning inside'
    },
    { bytes: Buffer.from('leftover"}\n'), raw: 'leftover"}' },
    { bytes: asJsonLine(message(2)) }
  ]
  let offset = 0
  return {
    bytes: Buffer.concat(parts.map(part => part.bytes)),
    lines: parts.map(part => {
      const start = offset
      offset += part.bytes.length
      return { ...part, start, end: offset }
    })
  }
}

const replay = <T>(
  bytes: Buffer,
  split: number,
  connection: typeof stdio,
  feed: (entry: RecordEntry, context: FoldContext) => readonly T[],
  startByte = 0
) => {
  const chunks =
    split === bytes.length
      ? [bytes]
      : [bytes.subarray(0, split), bytes.subarray(split)]
  return chunks.flatMap((chunk, seq) =>
    feed(
      {
        kind: 'bytes',
        stamp: { seq, wallMs: 0, monoMs: 0, formatVersion: 1 },
        connection,
        dir: 'in',
        opId: null,
        bytes: chunk
      },
      {
        incarnation,
        startByte: seq === 0 ? startByte : 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection,
          dir: 'in',
          seq,
          byteOffset
        })
      }
    )
  )
}

const point = (offset: number, split: number, length: number) =>
  offset < split
    ? { seq: 0, byteOffset: offset }
    : offset === length
      ? { seq: split === length ? 1 : 2, byteOffset: 0 }
      : { seq: 1, byteOffset: offset - split }

test.each([
  ['Codex', codex],
  ['Claude', claude],
  ['Cursor', cursor],
  ['Antigravity', antigravity]
] as const)('%s reports a native decode failure and keeps a separate session usable', (_name, provider) => {
  const first = fold(provider({ clientName: 'Hyper' }))
  const second = fold(provider({ clientName: 'Hyper' }))
  const bytes = Buffer.from('{}\n')
  const runtime = new RangeError(
    'Cannot create a string longer than the runtime permits'
  )
  const decode = vi
    .spyOn(TextDecoder.prototype, 'decode')
    .mockImplementationOnce(() => {
      throw runtime
    })
  try {
    const failure = (() => {
      try {
        replay(bytes, bytes.length, stdio, first)
      } catch (cause) {
        return cause
      }
      return undefined
    })()
    expect(failure).toMatchObject({
      message: expect.stringContaining('2-byte harness frame'),
      cause: runtime
    })
    expect(() => replay(bytes, bytes.length, stdio, second)).not.toThrow()
  } finally {
    decode.mockRestore()
  }
})

test('malformed lines retain byte anchors and replay boundaries', () => {
  const { bytes, lines } = fixture(id => ({ id, text: 'café' }))
  for (let split = 1; split <= bytes.length; split++) {
    const state: DecoderState = { bytes: [], anchor: null }
    const decoded = replay(bytes, split, stdio, (entry, context) =>
      decodeJsonLines(state, entry, context)
    )
    expect(decoded).toEqual(
      lines.map(({ start, end, raw }) => ({
        anchor: {
          incarnation,
          connection: stdio,
          dir: 'in',
          ...point(start, split, bytes.length)
        },
        replayFrom: point(end, split, bytes.length),
        value:
          raw !== undefined
            ? raw
            : { id: start === warning.length ? 1 : 2, text: 'café' }
      }))
    )
    expect(state).toEqual({ bytes: [], anchor: null })
  }
  const state: DecoderState = { bytes: [], anchor: null }
  const suffix = replay(
    bytes,
    bytes.length,
    stdio,
    (entry, context) => decodeJsonLines(state, entry, context),
    warning.length
  )
  expect(suffix[0]?.anchor.byteOffset).toBe(warning.length)
  expect(suffix[0]?.value).toEqual({ id: 1, text: 'café' })
})

// The previous implementation defines the on-disk decoder-state contract.
const oldDecode: typeof decodeJsonLines = (
  state,
  entry,
  context,
  direction = 'in',
  connection = 'stdio#0'
) => {
  if (
    entry.kind !== 'bytes' ||
    entry.dir !== direction ||
    entry.connection !== connection
  )
    return []
  const messages: ReturnType<typeof decodeJsonLines>[number][] = []
  for (let offset = context.startByte; offset < entry.bytes.length; offset++) {
    const byte = entry.bytes[offset]
    if (byte === undefined) continue
    state.anchor ??= context.anchorAt(offset)
    if (byte !== 10) {
      state.bytes.push(byte)
      continue
    }
    const anchor = state.anchor
    const bytes = Uint8Array.from(state.bytes)
    state.bytes = []
    state.anchor = null
    let value: unknown
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (text.trim() === '') continue
      try {
        value = JSON.parse(text)
      } catch {
        value = text
      }
    } catch {
      value = new TextDecoder('utf-8').decode(bytes)
    }
    messages.push({
      anchor,
      value,
      replayFrom:
        offset + 1 === entry.bytes.length
          ? { seq: entry.stamp.seq + 1, byteOffset: 0 }
          : { seq: entry.stamp.seq, byteOffset: offset + 1 }
    })
  }
  return messages
}

test('decoder matches previous version at every split and across saved states', () => {
  const bytes = Buffer.concat([
    Buffer.from('skip!{"word":"café 🐈"}\n\n \t\nmalformed {\n'),
    Buffer.from([0xc3, 0x28, 10]),
    Buffer.from('{"a":1}\n[true,2]\n"tail café')
  ])
  const feed = (
    decode: typeof decodeJsonLines,
    cuts: number[],
    initial: DecoderState = { bytes: [], anchor: null }
  ) => {
    const state = structuredClone(initial)
    let begin = 0
    const messages = cuts.flatMap((end, seq) => {
      const chunk = bytes.subarray(begin, end)
      begin = end
      const entry: RecordEntry = {
        kind: 'bytes',
        stamp: { seq, wallMs: 0, monoMs: 0, formatVersion: 1 },
        connection: stdio,
        dir: 'in',
        opId: null,
        bytes: chunk
      }
      const context: FoldContext = {
        incarnation,
        startByte: seq === 0 ? 5 : 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection: stdio,
          dir: 'in',
          seq,
          byteOffset
        })
      }
      return decode(state, entry, context)
    })
    return { state, messages }
  }
  for (let split = 5; split < bytes.length; split++) {
    expect(feed(decodeJsonLines, [split, bytes.length])).toEqual(
      feed(oldDecode, [split, bytes.length])
    )
    const second = Math.min(bytes.length, split + 3)
    expect(feed(decodeJsonLines, [split, second, bytes.length])).toEqual(
      feed(oldDecode, [split, second, bytes.length])
    )
  }
  let seed = 0x12345678
  for (let trial = 0; trial < 100; trial++) {
    const cuts: number[] = []
    let at = 5
    while (at < bytes.length) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      at = Math.min(bytes.length, at + 1 + (seed % 9))
      cuts.push(at)
    }
    expect(feed(decodeJsonLines, cuts)).toEqual(feed(oldDecode, cuts))
  }
  const continueWith = (
    first: typeof decodeJsonLines,
    second: typeof decodeJsonLines
  ) => {
    const state: DecoderState = { bytes: [], anchor: null }
    const messages = replay(
      bytes,
      12,
      stdio,
      (entry, context) => {
        if (entry.stamp.seq === 1) {
          // JSON persistence is the real cross-version boundary.
          Object.assign(state, JSON.parse(JSON.stringify(state)))
        }
        return (entry.stamp.seq === 0 ? first : second)(state, entry, context)
      },
      5
    )
    return { messages, state }
  }
  expect(continueWith(oldDecode, decodeJsonLines)).toEqual(
    continueWith(oldDecode, oldDecode)
  )
  expect(continueWith(decodeJsonLines, oldDecode)).toEqual(
    continueWith(oldDecode, oldDecode)
  )
})

test('large split lines retain owned bytes and decode without argument spreading', () => {
  const bytes = Buffer.from(
    `${JSON.stringify({ text: 'x'.repeat(2_000_000) })}\n`
  )
  const state: DecoderState = { bytes: [], anchor: null }
  const decoded = replay(bytes, 1_000_000, stdio, (entry, context) =>
    decodeJsonLines(state, entry, context)
  )
  bytes.fill(0)
  expect(decoded).toHaveLength(1)
  expect(decoded[0]?.value).toEqual({ text: 'x'.repeat(2_000_000) })
  expect(state).toEqual({ bytes: [], anchor: null })
})

test.each([
  'connection-closed',
  'connection-broken'
] as const)('%s flushes one unterminated inbound line at its original anchor', kind => {
  const apply = fold(codex({ clientName: 'Hyper' }))
  const context: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: stdio,
      dir: 'in',
      seq: 1,
      byteOffset
    })
  }
  const stamp = { seq: 1, wallMs: 0, monoMs: 0, formatVersion: 1 } as const
  const frame = { method: 'fixture/last', params: { text: 'final text' } }
  expect(
    apply(
      {
        kind: 'bytes',
        stamp,
        connection: stdio,
        dir: 'in',
        opId: null,
        bytes: Buffer.from(JSON.stringify(frame))
      },
      context
    )
  ).toEqual([])
  const close = {
    kind,
    stamp: { ...stamp, seq: 2 },
    connection: stdio
  } as const
  expect(apply(close, context)).toContainEqual(
    expect.objectContaining({
      type: 'raw',
      key: sourceKey({ anchor: context.anchorAt(0), kind: 'raw' }),
      frame
    })
  )
  expect(apply(close, context)).toEqual([])
})
