import type { DatabaseSync } from 'node:sqlite'
import { sequenceStride } from '../events/sequence.js'
import {
  MessageTailReleases,
  type TailRelease,
  UnreadableMessageTail
} from './message-tail-release.js'

const blockEntries = 96
const modes = ['replay', 'raw', 'payload'] as const
type Posting = Omit<TailRelease, 'value' | 'stagedPayload'>

function pack(entries: readonly Posting[]): Uint8Array {
  const bytes: number[] = []
  const number = (input: number) => {
    if (!Number.isSafeInteger(input) || input < 0)
      throw new UnreadableMessageTail('Invalid packed release position.')
    let remaining = input
    while (remaining >= 128) {
      bytes.push((remaining % 128) + 128)
      remaining = Math.floor(remaining / 128)
    }
    bytes.push(remaining)
  }
  let previous = entries[0]!.seq
  for (const entry of entries) {
    number(entry.seq - previous)
    previous = entry.seq
    const mode = entry.mode === 'inline' ? -1 : modes.indexOf(entry.mode)
    if (mode < 0) throw new Error('Unsupported packed release.')
    number(mode * 2 + Number(entry.visible))
    if (entry.mode === 'replay')
      number(Math.floor(entry.seq / sequenceStride) - entry.checkpoint!)
    else if (entry.mode === 'raw') {
      number(entry.source!)
      number(entry.offset!)
    } else {
      number(entry.size!)
      const provider = Buffer.from(entry.provider ?? '')
      number(provider.length)
      for (const byte of provider) bytes.push(byte)
    }
  }
  return Uint8Array.from(bytes)
}

function unpack(row: Record<string, unknown>): Posting[] {
  const first = Number(row['seq'])
  const type = row['type'] as TailRelease['type']
  const data = row['positions'] as Uint8Array
  let offset = 0
  const number = () => {
    let value = 0
    for (
      let place = 1;
      offset < data.length && place <= 2 ** 49;
      place *= 128
    ) {
      const byte = data[offset++]!
      value += (byte % 128) * place
      if (byte < 128 && Number.isSafeInteger(value)) return value
    }
    throw new UnreadableMessageTail('Invalid packed release position.')
  }
  const entries: Posting[] = []
  let seq = first
  while (offset < data.length) {
    seq += number()
    const flags = number()
    const mode = modes[Math.floor(flags / 2)]
    const entry: Posting = {
      seq,
      type,
      visible: flags % 2 === 1,
      mode: mode ?? 'replay',
      provider: null
    }
    if (mode === 'replay') {
      entry.checkpoint = Math.floor(seq / sequenceStride) - number()
    } else if (mode === 'raw') {
      entry.source = number()
      entry.offset = number()
    } else if (mode === 'payload') {
      entry.size = number()
      const length = number()
      if (offset + length > data.length)
        throw new UnreadableMessageTail('Invalid packed release provider.')
      if (length > 0)
        entry.provider = Buffer.from(
          data.subarray(offset, offset + length)
        ).toString()
      offset += length
    } else throw new UnreadableMessageTail('Invalid packed release mode.')
    entries.push(entry)
    if (entries.length > blockEntries)
      throw new UnreadableMessageTail('Oversized packed release block.')
  }
  return entries
}

export const packedReleaseSchema = `
      CREATE TABLE IF NOT EXISTS message_tail_release (
        seq INTEGER PRIMARY KEY, type TEXT NOT NULL, last INTEGER NOT NULL,
        first_visible INTEGER, positions BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_tail_release_type
        ON message_tail_release(type, seq);
      CREATE INDEX IF NOT EXISTS message_tail_release_visible
        ON message_tail_release(type, first_visible) WHERE first_visible IS NOT NULL;
      CREATE INDEX IF NOT EXISTS message_tail_release_end
        ON message_tail_release(last);
      CREATE TABLE IF NOT EXISTS message_tail_release_payload (
        seq INTEGER NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY (seq, part)
      );
      CREATE TABLE IF NOT EXISTS message_tail_release_progress (
        id INTEGER PRIMARY KEY, epoch TEXT NOT NULL, through INTEGER NOT NULL
      );
    `

/** Slot 3 uses its own versioned prefix. Older builds own slots 0–2. */
export class PackedReleases extends MessageTailReleases {
  override ensure(): void {
    if (this.exists) return
    this.db.exec(this.sql(packedReleaseSchema))
  }

  private save(entries: readonly Posting[]): void {
    this.prepare(`
      INSERT OR REPLACE INTO message_tail_release VALUES (?, ?, ?, ?, ?)
    `).run(
      entries[0]!.seq,
      entries[0]!.type,
      entries.at(-1)!.seq,
      entries.find(entry => entry.visible)?.seq ?? null,
      pack(entries)
    )
  }

  override write(entries: readonly TailRelease[]): void {
    const groups = new Map<string, Posting[]>()
    for (const entry of entries) {
      if (entry.stagedPayload !== undefined)
        this.stagePayload(entry.seq, 0, entry.stagedPayload)
      const group = groups.get(entry.type)
      if (group === undefined) groups.set(entry.type, [entry])
      else group.push(entry)
    }
    for (const [type, group] of groups) {
      const last = this.prepare(`
        SELECT seq, type, positions FROM message_tail_release
        WHERE type = ? ORDER BY seq DESC LIMIT 1
      `).get(type)
      const previous = last === undefined ? [] : unpack(last)
      const block = previous.length === blockEntries ? [] : previous
      for (const entry of group) {
        block.push(entry)
        if (block.length === blockEntries) {
          this.save(block)
          block.length = 0
        }
      }
      if (block.length > 0) this.save(block)
    }
  }

  override trimUnpublished(): boolean {
    if (!this.exists) return false
    const through = this.publishedThrough() ?? -1
    if (super.trimUnpublished()) return true
    const blocks = this.prepare(`
      SELECT seq, type, positions FROM message_tail_release
      WHERE last > ? ORDER BY last LIMIT 4
    `).all(through)
    for (const block of blocks) {
      const prefix = unpack(block).filter(entry => entry.seq <= through)
      if (prefix.length) this.save(prefix)
      else
        this.prepare('DELETE FROM message_tail_release WHERE seq = ?').run(
          Number(block['seq'])
        )
    }
    return blocks.length === 4
  }

  override before(
    type: string,
    raw: boolean,
    bound: number,
    count: number
  ): Posting[] {
    const key = raw ? 'seq' : 'first_visible'
    const previous = this.prepare(`
      SELECT seq, type, first_visible, positions FROM message_tail_release
      WHERE type = ? AND ${key} < ? ORDER BY ${key} DESC LIMIT 1
    `)
    const found: Posting[] = []
    let cursor = bound
    while (found.length < count) {
      const block = previous.get(type, cursor)
      if (block === undefined) break
      const entries = unpack(block)
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]!
        if (entry.seq < bound && (raw || entry.visible)) found.push(entry)
        if (found.length === count) break
      }
      cursor = Number(block[key])
    }
    return found
  }

  override hasNewer(
    type: string,
    raw: boolean,
    bound: number,
    through: number
  ): boolean {
    return (this.before(type, raw, through + 1, 1)[0]?.seq ?? -1) >= bound
  }
}
