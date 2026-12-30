import type { Reply, Request, SpawnInput, SpawnResult } from './protocol.gen.js'
import {
  MAX_FRAME_BYTES,
  MAX_HEADER_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_SPAWN_HEADER_BYTES
} from './protocol.gen.js'

export type KeeperMessage = Request | Reply | SpawnInput | SpawnResult
type JsonObject = Record<string, unknown>

const object = (value: unknown): JsonObject | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined

const isSpawnInput = (header: JsonObject): boolean =>
  Number.isSafeInteger(header['formatVersion']) &&
  object(header['launch']) !== undefined

/** Only the Rust protocol's byte-bearing variants carry a raw payload. */
const payloadSlot = (header: JsonObject): JsonObject | undefined => {
  if (header['type'] === 'note' || header['type'] === 'write') return header
  if (header['type'] === 'watch') {
    const item = object(header['item'])
    const entry = item?.['type'] === 'entry' ? object(item['entry']) : undefined
    if (entry?.['kind'] === 'bytes' || entry?.['kind'] === 'note') return entry
  }
  return undefined
}

/** Separate buffers avoid copying the raw bytes into the JSON frame. */
export const encodeKeeperFrame = (
  message: KeeperMessage
): readonly Buffer[] => {
  let header: JsonObject = { ...message }
  const slot = payloadSlot(header)
  let raw: Buffer = Buffer.alloc(0)
  if (slot !== undefined) {
    const bytes = slot['bytes']
    if (!(bytes instanceof Uint8Array))
      throw new Error('Invalid Keeper payload.')
    if (bytes.byteLength > MAX_MESSAGE_BYTES)
      throw new Error('Keeper payload is too large.')
    raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (slot === header) {
      header['bytes'] = null
    } else {
      header = {
        ...header,
        item: { ...object(header['item']), entry: { ...slot, bytes: null } }
      }
    }
  }
  const json = Buffer.from(JSON.stringify(header), 'utf8')
  const maxHeaderBytes = isSpawnInput(header)
    ? MAX_SPAWN_HEADER_BYTES
    : MAX_HEADER_BYTES
  if (json.length > maxHeaderBytes)
    throw new Error('Keeper header is too large.')
  const prefix = Buffer.alloc(8)
  prefix.writeUInt32BE(4 + json.length + raw.length, 0)
  prefix.writeUInt32BE(json.length, 4)
  return raw.length === 0 ? [prefix, json] : [prefix, json, raw]
}

const parseBody = (body: Buffer): JsonObject => {
  const length = body.readUInt32BE(0)
  if (length === 0 || length > body.length - 4) {
    throw new Error('Invalid Keeper header length.')
  }
  const spawnPrefix = body
    .toString('utf8', 4, 4 + Math.min(length, 32))
    .startsWith('{"formatVersion":')
  if (length > (spawnPrefix ? MAX_SPAWN_HEADER_BYTES : MAX_HEADER_BYTES)) {
    throw new Error('Invalid Keeper header length.')
  }
  const raw = body.subarray(4 + length)
  if (raw.length > MAX_MESSAGE_BYTES)
    throw new Error('Keeper payload is too large.')
  const header = object(
    JSON.parse(body.toString('utf8', 4, 4 + length)) as unknown
  )
  if (header === undefined) throw new Error('Invalid Keeper header.')
  const maxHeaderBytes = isSpawnInput(header)
    ? MAX_SPAWN_HEADER_BYTES
    : MAX_HEADER_BYTES
  if (length > maxHeaderBytes) throw new Error('Invalid Keeper header length.')
  const slot = payloadSlot(header)
  if (slot !== undefined) {
    if (slot['bytes'] !== null)
      throw new Error('Invalid Keeper payload placeholder.')
    slot['bytes'] = raw
  } else if (raw.length !== 0) {
    throw new Error('Unexpected Keeper payload.')
  }
  return header
}

/** Decodes fragmented or coalesced frames, retaining at most one unfinished body. */
export async function* decodeKeeperFrames(
  source: AsyncIterable<Buffer>
): AsyncGenerator<JsonObject, void> {
  const prefix = Buffer.alloc(4)
  let prefixUsed = 0
  let body: Buffer | undefined
  let bodyUsed = 0
  for await (const chunk of source) {
    let offset = 0
    while (offset < chunk.length) {
      if (body === undefined) {
        const count = Math.min(
          prefix.length - prefixUsed,
          chunk.length - offset
        )
        chunk.copy(prefix, prefixUsed, offset, offset + count)
        offset += count
        prefixUsed += count
        if (prefixUsed < prefix.length) continue
        const length = prefix.readUInt32BE(0)
        if (length < 5 || length > MAX_FRAME_BYTES) {
          throw new Error('Invalid Keeper frame length.')
        }
        body = Buffer.allocUnsafe(length)
      }
      const count = Math.min(body.length - bodyUsed, chunk.length - offset)
      chunk.copy(body, bodyUsed, offset, offset + count)
      offset += count
      bodyUsed += count
      if (bodyUsed === body.length) {
        const message = parseBody(body)
        body = undefined
        bodyUsed = 0
        prefixUsed = 0
        yield message
      }
    }
  }
  if (prefixUsed !== 0 || body !== undefined)
    throw new Error('Truncated Keeper frame.')
}
