import type { DatabaseSync } from 'node:sqlite'
import type { SharedEntry } from '../events/schema.js'

export class UnreadableMessageTail extends Error {}

export const releaseReplayRows = 512
export const releasePayloadChunk = 128 * 1024

export type TailRelease = {
  seq: number
  type: SharedEntry['type']
  visible: boolean
  mode: 'inline' | 'raw' | 'replay' | 'payload'
  value: Uint8Array | null
  provider: string | null
  checkpoint?: number
  source?: number
  offset?: number
  size?: number
}

/** One chunk of a payload that a payload release points at. */
export type ReleasePayload = {
  seq: number
  offset: number
  bytes: Uint8Array
  /** Bytes of the whole payload. */
  size: number
}

export type ReleasePublication = {
  epoch: string
  through: number
  entries: readonly TailRelease[]
  /** Chunks of these entries that were not staged earlier. */
  payloads?: readonly ReleasePayload[]
}

/** Entries in the active slot are visible only up to its published row end. */
export class MessageTailReleases {
  protected readonly db: DatabaseSync
  private readonly prefix: string

  constructor(db: DatabaseSync, prefix: string) {
    this.db = db
    this.prefix = prefix
  }

  protected sql(statement: string): string {
    return statement.replaceAll('message_tail_', this.prefix)
  }

  protected prepare(statement: string) {
    return this.db.prepare(this.sql(statement))
  }

  protected get exists(): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
        )
        .get(`${this.prefix}release_progress`) !== undefined
    )
  }

  ensure(): void {
    if (this.exists) return
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS message_tail_release (
        seq INTEGER PRIMARY KEY, type TEXT NOT NULL, visible INTEGER NOT NULL,
        mode TEXT NOT NULL, value BLOB, provider TEXT
      );
      CREATE INDEX IF NOT EXISTS message_tail_release_type
        ON message_tail_release (type, seq);
      CREATE INDEX IF NOT EXISTS message_tail_release_visible
        ON message_tail_release (type, visible, seq);
      CREATE TABLE IF NOT EXISTS message_tail_release_payload (
        seq INTEGER NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY (seq, part)
      );
      CREATE TABLE IF NOT EXISTS message_tail_release_progress (
        id INTEGER PRIMARY KEY, epoch TEXT NOT NULL, through INTEGER NOT NULL
      );`.replaceAll('message_tail_', this.prefix)
    )
  }

  through(epoch: string): number | undefined {
    if (!this.exists) return undefined
    const row = this.prepare(
      'SELECT through FROM message_tail_release_progress WHERE id = 1 AND epoch = ?'
    ).get(epoch)
    return row === undefined ? undefined : Number(row['through'])
  }

  published(): { epoch: string; through: number } | undefined {
    if (!this.exists) return undefined
    const row = this.prepare(
      'SELECT epoch, through FROM message_tail_release_progress WHERE id = 1'
    ).get()
    return row === undefined
      ? undefined
      : { epoch: String(row['epoch']), through: Number(row['through']) }
  }

  publishedThrough(): number | undefined {
    return this.published()?.through
  }

  /**
   * Only the prefix covered by the published bound is visible to readers.
   * keepPayloads leaves the staged payloads for the build that wrote them.
   */
  trimUnpublished(keepPayloads = false): boolean {
    if (!this.exists) return false
    const through = this.publishedThrough() ?? -1
    const payloads = keepPayloads
      ? 0
      : this.prepare(`
      DELETE FROM message_tail_release_payload WHERE rowid IN (
        SELECT rowid FROM message_tail_release_payload WHERE seq > ?
        ORDER BY seq, part LIMIT 2
      )
    `).run(through).changes
    const entries = this.prepare(`
      DELETE FROM message_tail_release WHERE seq IN (
        SELECT seq FROM message_tail_release WHERE seq > ?
        ORDER BY seq LIMIT 32
      )
    `).run(through)
    return payloads === 2 || entries.changes === 32
  }

  invalidate(): void {
    if (this.exists)
      this.prepare('DELETE FROM message_tail_release_progress').run()
  }

  write(entries: readonly TailRelease[]): void {
    if (entries.length === 0) return
    const write = this.prepare(
      'INSERT OR REPLACE INTO message_tail_release VALUES (?, ?, ?, ?, ?, ?)'
    )
    for (const entry of entries)
      write.run(
        entry.seq,
        entry.type,
        Number(entry.visible),
        entry.mode,
        entry.value,
        entry.provider
      )
  }

  publish({
    epoch,
    through,
    entries,
    payloads = []
  }: ReleasePublication): void {
    for (const { seq, offset, bytes } of payloads)
      this.stagePayload(seq, offset, bytes)
    this.write(entries)
    this.prepare(
      'INSERT OR REPLACE INTO message_tail_release_progress VALUES (1, ?, ?)'
    ).run(epoch, through)
  }

  before(
    type: string,
    raw: boolean,
    bound: number,
    count: number
  ): Omit<TailRelease, 'value'>[] {
    return this.prepare(`
      SELECT seq, type, visible, mode, provider FROM message_tail_release
      WHERE type = ? AND seq < ? ${raw ? '' : 'AND visible = 1'}
      ORDER BY seq DESC LIMIT ?
    `)
      .all(type, bound, count)
      .map(row => ({
        seq: Number(row['seq']),
        type: row['type'] as TailRelease['type'],
        visible: row['visible'] === 1,
        mode: row['mode'] as TailRelease['mode'],
        provider: row['provider'] as TailRelease['provider']
      }))
  }

  value(seq: number): Uint8Array | undefined {
    const value = this.prepare(
      'SELECT value FROM message_tail_release WHERE seq = ?'
    ).get(seq)?.['value']
    return value instanceof Uint8Array ? value : undefined
  }

  valueBytes(seq: number): number | undefined {
    const bytes = this.prepare(
      'SELECT length(value) AS bytes FROM message_tail_release WHERE seq = ?'
    ).get(seq)?.['bytes']
    return typeof bytes === 'number' ? bytes : undefined
  }

  hasNewer(
    type: string,
    raw: boolean,
    bound: number,
    through: number
  ): boolean {
    return (
      this.prepare(`
      SELECT 1 FROM message_tail_release
      WHERE type = ? AND seq >= ? AND seq <= ? ${raw ? '' : 'AND visible = 1'}
      LIMIT 1
    `).get(type, bound, through) !== undefined
    )
  }

  stagePayload(seq: number, offset: number, bytes: Uint8Array): void {
    this.prepare(
      'INSERT OR REPLACE INTO message_tail_release_payload VALUES (?, ?, ?)'
    ).run(seq, offset, bytes)
  }

  /**
   * How many bytes of each payload are staged, for the first ones in a range.
   * Each takes two key lookups, however many chunks it has.
   */
  payloadSizes(
    from: number,
    through: number,
    count: number
  ): { seq: number; bytes: number }[] {
    const next = this.prepare(`
      SELECT seq FROM message_tail_release_payload
      WHERE seq >= ? AND seq <= ? ORDER BY seq LIMIT 1
    `)
    const last = this.prepare(`
      SELECT part, length(bytes) AS bytes FROM message_tail_release_payload
      WHERE seq = ? ORDER BY part DESC LIMIT 1
    `)
    const sizes: { seq: number; bytes: number }[] = []
    let cursor = from
    while (sizes.length < count) {
      const row = next.get(cursor, through)
      if (row === undefined) break
      const seq = Number(row['seq'])
      const chunk = last.get(seq)!
      sizes.push({ seq, bytes: Number(chunk['part']) + Number(chunk['bytes']) })
      cursor = seq + 1
    }
    return sizes
  }

  async payload(
    seq: number,
    size: number,
    check: () => void,
    pause: () => Promise<void>
  ): Promise<Uint8Array | undefined> {
    if (!Number.isSafeInteger(size) || size <= 0) return undefined
    const bytes = Buffer.allocUnsafe(size)
    const read = this.prepare(
      'SELECT bytes FROM message_tail_release_payload WHERE seq = ? AND part = ?'
    )
    for (let offset = 0; offset < size; offset += releasePayloadChunk) {
      check()
      const part = read.get(seq, offset)?.['bytes']
      if (
        !(part instanceof Uint8Array) ||
        part.byteLength !== Math.min(releasePayloadChunk, size - offset)
      )
        return undefined
      bytes.set(part, offset)
      if (offset + releasePayloadChunk < size) await pause()
    }
    return bytes
  }
}
