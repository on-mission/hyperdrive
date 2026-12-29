import { createHash, hash } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'

export const literalRawHistory = 0
export const chunkedRawHistory = 1

const minChunkBytes = 1024
const maxChunkBytes = 16_384
const minEncodeBytes = 8_192
const sampleBytes = 64 * 1024
const writeBudgetBytes = 1024 * 1024

export const rawHistoryWriteBudget = () => ({ remaining: writeBudgetBytes })
type WriteBudget = ReturnType<typeof rawHistoryWriteBudget>

const spend = (budget: WriteBudget, bytes: number): boolean => {
  if (budget.remaining < bytes) return false
  budget.remaining -= bytes
  return true
}
// This only caps the extra synchronous encoding work. Larger rows stay literal.
const maxEncodeBytes = 4 * 1024 * 1024
const chunkRowOverhead = 96
const digestBytes = 32
const headerBytes = 4 + digestBytes
const idBytes = 8

// Gear[i] is the first eight bytes, big-endian, of MD5(64 bytes of i): the
// FastCDC gear table. A 64-bit shift-and-add drops a byte after 64 steps.
const gearHi = new Uint32Array(256)
const gearLo = new Uint32Array(256)
for (let index = 0; index < 256; index++) {
  const digest = createHash('md5').update(Buffer.alloc(64, index)).digest()
  gearHi[index] = digest.readUInt32BE(0)
  gearLo[index] = digest.readUInt32BE(4)
}

// FastCDC's 2 KiB mask. The bits sit in the mixed half of the gear word. A
// wider mask still runs out to the maximum on long stretches, and a maximum
// cut moves with whatever bytes were inserted in front of it.
const cutMaskHi = 0x0000d900
const cutMaskLo = 0x03530000

const roll = (hi: number, lo: number, byte: number): [number, number] => {
  const shiftedLo = (lo << 1) >>> 0
  const shiftedHi = (((hi << 1) >>> 0) + (lo >>> 31)) >>> 0
  const sumLo = (shiftedLo + gearLo[byte]!) >>> 0
  const sumHi = (shiftedHi + gearHi[byte]! + (sumLo < shiftedLo ? 1 : 0)) >>> 0
  return [sumHi, sumLo]
}

function* split(bytes: Uint8Array): Generator<Buffer> {
  const value = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let start = 0
  let hi = 0
  let lo = 0
  for (let index = 0; index < value.length; index++) {
    ;[hi, lo] = roll(hi, lo, value[index]!)
    const length = index + 1 - start
    if (
      length >= minChunkBytes &&
      (length === maxChunkBytes ||
        ((hi & cutMaskHi) === 0 && (lo & cutMaskLo) === 0))
    ) {
      yield value.subarray(start, index + 1)
      start = index + 1
      // The hash keeps running. Resetting it would tie later cuts to the
      // chunk phase, so an insertion would move the unchanged tail.
    }
  }
  if (start < value.length) yield value.subarray(start)
}

type Chunk = { bytes: Buffer; id?: bigint }

export class RawHistoryCodec {
  private find?: StatementSync
  private insert?: StatementSync
  private read?: StatementSync
  private readLiteral?: StatementSync
  private previousLiteral?: { position: number; sample: ReadonlySet<string> }
  private hasChunk?: StatementSync

  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  /** A small prefix probe rejects cold candidates before the full encoding. */
  encode(
    bytes: Uint8Array,
    position?: number,
    budget = rawHistoryWriteBudget()
  ): Buffer | undefined {
    const sampleLength = Math.min(bytes.length, sampleBytes)
    if (
      bytes.length < minEncodeBytes ||
      bytes.length + sampleLength > budget.remaining
    )
      return undefined
    if (!this.db.isTransaction)
      throw new Error('Raw history encoding requires a history transaction.')
    spend(budget, sampleLength)
    this.hasChunk ??= this.db.prepare(
      'SELECT 1 FROM raw_history_chunk WHERE digest = ? LIMIT 1'
    )
    const sample = new Set<string>()
    let promising = false
    for (const part of split(bytes.subarray(0, sampleLength))) {
      const digest = hash('sha256', part, 'buffer')
      const key = digest.toString('hex')
      promising ||=
        sample.has(key) ||
        this.previousLiteral?.sample.has(key) === true ||
        this.hasChunk.get(digest) !== undefined
      sample.add(key)
    }
    if (!promising) {
      if (position !== undefined) this.previousLiteral = { position, sample }
      return undefined
    }
    spend(budget, bytes.length)
    this.find ??= this.db.prepare(
      'SELECT id, value FROM raw_history_chunk WHERE digest = ? LIMIT 5'
    )
    this.find.setReadBigInts(true)
    const known = new Map<string, Chunk[]>()
    const added: { digest: Buffer; chunk: Chunk }[] = []
    const chunks: Chunk[] = []
    let size = headerBytes
    for (const part of split(bytes)) {
      const digest = hash('sha256', part, 'buffer')
      const key = digest.toString('hex')
      let matches = known.get(key)
      if (matches === undefined) {
        matches = this.find.all(digest).map(row => ({
          id: row['id'] as bigint,
          bytes: Buffer.from(row['value'] as Uint8Array)
        }))
        known.set(key, matches)
      }
      // A digest selects a bounded bucket. Only byte equality permits reuse.
      let chunk = matches.find(candidate => candidate.bytes.equals(part))
      if (chunk === undefined) {
        if (matches.length >= 5) return undefined
        chunk = { bytes: part }
        matches.push(chunk)
        added.push({ digest, chunk })
        size += part.length + chunkRowOverhead
      }
      size += idBytes
      chunks.push(chunk)
    }

    if (size >= bytes.length) {
      // Seed the dictionary only after an exact repeat is observed. A first
      // literal stays intact. A later matching row can pay the small chunk
      // overhead once, even before later frames realize the full savings.
      const shared = this.repeatedLiteralBytes(added, budget)
      if (shared < bytes.length / 2 || size > bytes.length * 1.1) {
        if (position !== undefined) this.previousLiteral = { position, sample }
        return undefined
      }
    }

    if (added.length > 0) {
      this.insert ??= this.db.prepare(
        'INSERT INTO raw_history_chunk (digest, value) VALUES (?, ?)'
      )
      this.insert.setReadBigInts(true)
      for (const { digest, chunk } of added)
        chunk.id = BigInt(this.insert.run(digest, chunk.bytes).lastInsertRowid)
    }
    const manifest = Buffer.allocUnsafe(headerBytes + chunks.length * idBytes)
    manifest.writeUInt32LE(bytes.length)
    hash('sha256', bytes, 'buffer').copy(manifest, 4)
    for (const [index, chunk] of chunks.entries())
      manifest.writeBigUInt64LE(chunk.id!, headerBytes + index * idBytes)
    return manifest
  }

  private repeatedLiteralBytes(
    added: readonly { digest: Buffer; chunk: Chunk }[],
    budget: WriteBudget
  ): number {
    if (this.previousLiteral === undefined) return 0
    this.readLiteral ??= this.db.prepare(
      'SELECT value FROM history_raw WHERE position = ? AND codec = 0 AND length(value) <= ?'
    )
    const value = this.readLiteral.get(
      this.previousLiteral.position,
      budget.remaining
    )?.['value']
    if (!(value instanceof Uint8Array) || !spend(budget, value.length)) return 0
    const candidates = new Map<string, Buffer[]>()
    for (const { digest, chunk } of added) {
      const key = digest.toString('hex')
      const matches = candidates.get(key) ?? []
      matches.push(chunk.bytes)
      candidates.set(key, matches)
    }
    const seen = new Set<Buffer>()
    let shared = 0
    for (const part of split(value)) {
      const digest = hash('sha256', part, 'hex')
      const match = candidates.get(digest)?.find(bytes => bytes.equals(part))
      if (match === undefined || seen.has(match)) continue
      seen.add(match)
      shared += match.length
    }
    return shared
  }

  decode(bytes: Uint8Array, codec: unknown): Uint8Array {
    if (codec === literalRawHistory) return bytes
    if (codec !== chunkedRawHistory)
      throw new Error('Unknown raw history codec.')
    const manifest = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength
    )
    if (
      manifest.length < headerBytes + idBytes ||
      (manifest.length - headerBytes) % idBytes !== 0
    )
      throw new Error('Invalid raw history chunk list.')
    const length = manifest.readUInt32LE()
    const count = (manifest.length - headerBytes) / idBytes
    if (
      length < minEncodeBytes ||
      length > maxEncodeBytes ||
      count > Math.ceil(length / minChunkBytes)
    )
      throw new Error('Invalid raw history chunk length.')

    this.read ??= this.db.prepare(
      'SELECT value FROM raw_history_chunk WHERE id = ? AND length(value) BETWEEN 1 AND ?'
    )
    const value = Buffer.allocUnsafe(length)
    let written = 0
    for (
      let offset = headerBytes;
      offset < manifest.length;
      offset += idBytes
    ) {
      const id = manifest.readBigUInt64LE(offset)
      if (id === 0n || id > 0x7fffffffffffffffn)
        throw new Error('Invalid raw history chunk id.')
      const chunk = this.read.get(id, maxChunkBytes)?.['value']
      if (
        !(chunk instanceof Uint8Array) ||
        chunk.length === 0 ||
        chunk.length > maxChunkBytes ||
        written + chunk.length > length
      )
        throw new Error('Missing or invalid raw history chunk.')
      value.set(chunk, written)
      written += chunk.length
    }
    if (
      written !== length ||
      !hash('sha256', value, 'buffer').equals(manifest.subarray(4, headerBytes))
    )
      throw new Error('Raw history chunk checksum does not match.')
    return value
  }
}
