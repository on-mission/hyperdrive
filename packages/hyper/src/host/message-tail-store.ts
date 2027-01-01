import { existsSync } from 'node:fs'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { deserialize, serialize } from 'node:v8'
import type { SharedProjectionCheckpoint } from '../events/projection.js'
import { rowEndSequence } from '../events/sequence.js'
import type { SequencedProjectionCheckpoint } from '../events/sequenced-projection.js'
import { DerivedFilePending } from './derived-file.js'
import {
  MessageTailReleases,
  type ReleasePayload,
  type ReleasePublication,
  type TailRelease,
  UnreadableMessageTail
} from './message-tail-release.js'
import { PackedReleases, packedReleaseSchema } from './packed-releases.js'
import type { SaveTimes, SaveWhere } from './save-times.js'
import { messageTailSchema } from './store-migrations/12-message-tail.js'

export type TailRawSlot = {
  file?: string
  position: number
  keys: Uint8Array | null
}

export type TailPosition = { page: number; entry: number }

export type MessageTailPositions = {
  cursor: number
  messages: number
  entries: number
  lastByType: Map<string, TailPosition>
}

export type OpenMessageTail = MessageTailPositions & { held: boolean }

export type MessageTailPoint = MessageTailPositions & {
  checkpoint: SharedProjectionCheckpoint
  epoch?: string
  sequence?: Omit<SequencedProjectionCheckpoint, 'projection'>
}

export type MessageTailHead = MessageTailPoint & {
  logic: string
  prefix: string
  savedCheckpoint: number
}

export type MessageTailSeekPoint = Pick<
  MessageTailHead,
  'cursor' | 'epoch' | 'logic' | 'prefix' | 'messages'
> & { complete: boolean }

export type TailMessage = TailPosition & {
  number: number
  id: string
  type: 'message.user' | 'text.completed'
}

type MessageType = TailMessage['type']

export { UnreadableMessageTail }

const positions = (value: MessageTailPositions | undefined): boolean =>
  value != null &&
  Number.isSafeInteger(value.cursor) &&
  value.cursor >= 0 &&
  Number.isSafeInteger(value.messages) &&
  Number.isSafeInteger(value.entries) &&
  value.lastByType instanceof Map

const checkpoint = (value: MessageTailPoint | undefined): boolean =>
  positions(value) &&
  value?.checkpoint?.projection?.tools instanceof Map &&
  value.checkpoint.order?.open instanceof Map &&
  Array.isArray(value.checkpoint.order.pending) &&
  value.checkpoint.state?.record != null &&
  (value.sequence === undefined ||
    (typeof value.epoch === 'string' &&
      Number.isSafeInteger(value.sequence.through) &&
      value.sequence.through === rowEndSequence(value.cursor) &&
      (value.sequence.lastSeq === null ||
        (Number.isSafeInteger(value.sequence.lastSeq) &&
          value.sequence.lastSeq >= 0 &&
          value.sequence.lastSeq <= value.sequence.through)) &&
      typeof value.sequence.overflow === 'boolean'))

export const legacyReleaseCoverageSlot = 2
export const releaseCoverageSlot = 3
export type MessageTailSlot =
  | 0
  | 1
  | typeof legacyReleaseCoverageSlot
  | typeof releaseCoverageSlot
const prefixes = {
  0: 'message_tail_',
  1: 'message_tail_next_',
  [legacyReleaseCoverageSlot]: 'message_tail_typed_',
  [releaseCoverageSlot]: 'message_tail_packed_v1_'
} as const
const prefix = (slot: MessageTailSlot) => prefixes[slot]
const trimRows = 128
const retirementSqlMs = 14
// One batch of an older index copied into the derived file.
const copyRows = 1024
const copyBytes = 512 * 1024

const tableExists = (db: DatabaseSync, name: string): boolean =>
  db
    .prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?')
    .get('table', name) !== undefined

type PayloadPointer = { readonly messageTailPayload: string }
const payloadPointer = (value: unknown): value is PayloadPointer =>
  value != null &&
  typeof value === 'object' &&
  typeof (value as Partial<PayloadPointer>).messageTailPayload === 'string'

/**
 * The session-wide message index. The two message slots live in `tail`, the
 * session's derived file. Typed coverage lives in `main`, the root store,
 * beside the message slots an older Hyper used.
 */
export class MessageTailStore {
  private readonly main: DatabaseSync
  /** The derived file, opened only when a message slot is used. */
  private readonly source: DatabaseSync | (() => DatabaseSync)
  private chosen: MessageTailSlot | undefined
  /** Set by a build that is timed. */
  saveTimes: SaveTimes | undefined

  constructor(
    main: DatabaseSync,
    slot?: MessageTailSlot,
    tail: DatabaseSync | (() => DatabaseSync) = main
  ) {
    this.main = main
    this.source = tail
    this.chosen = slot
  }

  get slot(): MessageTailSlot {
    this.chosen ??= this.slots()?.['active'] === 1 ? 1 : 0
    return this.chosen
  }

  private get tail(): DatabaseSync {
    return typeof this.source === 'function' ? this.source() : this.source
  }

  /** The file of this slot. */
  private get db(): DatabaseSync {
    return this.slot === 0 || this.slot === 1 ? this.tail : this.main
  }

  /** Whether the message slots are those of an older Hyper. */
  get old(): boolean {
    return this.source === this.main
  }

  private slots(): Record<string, unknown> | undefined {
    if (!tableExists(this.tail, 'message_tail_slot')) return undefined
    return this.tail
      .prepare('SELECT active, retired FROM message_tail_slot WHERE id = 1')
      .get()
  }

  private exists(name: string): boolean {
    return tableExists(this.db, name)
  }

  private sql(statement: string): string {
    return statement.replaceAll('message_tail_', prefix(this.slot))
  }

  private prepare(statement: string) {
    return this.db.prepare(this.sql(statement))
  }

  at(slot: MessageTailSlot): MessageTailStore {
    if (this.chosen === slot) return this
    const store = new MessageTailStore(this.main, slot, this.source)
    store.saveTimes = this.saveTimes
    return store
  }

  /**
   * The slot to read message pages from. The tables of an older Hyper answer
   * until the derived file has an index, or while it is being prepared.
   */
  readable(): MessageTailStore {
    if (this.old) return this
    const old = this.inMain()
    try {
      return this.hasHead() || !old.hasHead() ? this : old
    } catch (error) {
      if (error instanceof DerivedFilePending) return old
      throw error
    }
  }

  /**
   * Copies one batch of an older Hyper's index into this empty slot and
   * returns whether there is more. The head goes last, with the other rows
   * that make the index visible, so a partial copy is never read. A later
   * call goes on after the rows already here.
   */
  copyFromMain(): boolean {
    const old = this.inMain()
    const tables = [
      ['message', 'number'],
      ['checkpoint', 'cursor'],
      ['payload', 'rowid'],
      ['payload_ref', 'cursor'],
      ['seek_metadata', 'key']
    ] as const
    let more = false
    let bytes = 0
    let count = 0
    this.transaction(() => {
      const insert = (
        target: string,
        row: Record<string, SQLOutputValue>
      ): void => {
        const names = Object.keys(row)
        this.db
          .prepare(
            `INSERT OR REPLACE INTO ${target} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`
          )
          .run(...Object.values(row))
      }
      const copy = (table: string, key: string, first: number): boolean => {
        const source = prefix(old.slot) + table
        const target = prefix(this.slot) + table
        if (!tableExists(this.main, source)) return false
        if (!this.exists(target))
          for (const { sql } of this.main
            .prepare(
              'SELECT sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type DESC'
            )
            .all(source))
            this.db.exec(
              String(sql).replaceAll(prefix(old.slot), prefix(this.slot))
            )
        const last = this.db
          .prepare(
            `SELECT max(${key}) AS last FROM ${target} WHERE ${key} >= ?`
          )
          .get(first)?.['last']
        const rows = this.main
          .prepare(
            `SELECT ${key === 'rowid' ? 'rowid AS rowid, ' : ''}* FROM ${source} WHERE ${key} > ? ORDER BY ${key} LIMIT ${copyRows}`
          )
          .iterate(last == null ? first - 1 : Number(last))
        for (const row of rows) {
          const values = Object.values(row)
          insert(target, row)
          for (const value of values)
            if (value instanceof Uint8Array) bytes += value.byteLength
          if (++count >= copyRows || bytes >= copyBytes) return true
        }
        return false
      }
      for (const [table, key] of tables) {
        // Key 0 of the metadata says the index is current.
        const first = table === 'seek_metadata' ? 1 : -2
        if (!copy(table, key, first)) continue
        more = true
        return
      }
      for (const [table, key, value] of [
        ['seek_metadata', 'key', 0],
        ['open', 'id', 1],
        ['head', 'id', 1]
      ] as const) {
        const source = prefix(old.slot) + table
        if (!tableExists(this.main, source)) continue
        const row = this.main
          .prepare(`SELECT * FROM ${source} WHERE ${key} = ?`)
          .get(value)
        if (row !== undefined) insert(prefix(this.slot) + table, row)
      }
    })
    return more
  }

  /** The tables in the root store, message slots of an older Hyper included. */
  inMain(slot?: MessageTailSlot): MessageTailStore {
    const store = new MessageTailStore(this.main, slot)
    store.saveTimes = this.saveTimes
    return store
  }

  other(): MessageTailStore {
    return this.at(this.slot === 0 ? 1 : 0)
  }

  isActive(): boolean {
    return this.slot === (this.slots()?.['active'] ?? 0)
  }

  generation(): number {
    if (!this.exists(`${prefix(this.slot)}generation`)) return 0
    const row = this.prepare(
      'SELECT value FROM message_tail_generation WHERE id = 1'
    ).get()
    return Number(row?.['value'] ?? 0)
  }

  releases(): MessageTailReleases {
    return this.slot === releaseCoverageSlot
      ? new PackedReleases(this.db, prefix(this.slot))
      : new MessageTailReleases(this.db, prefix(this.slot))
  }

  retired(): MessageTailSlot | undefined {
    const retired = this.slots()?.['retired']
    return retired === 0 || retired === 1 ? retired : undefined
  }

  ensure(): void {
    const names = ['head', 'open', 'checkpoint', 'message'].map(
      table => prefix(this.slot) + table
    )
    const present = this.db
      .prepare(`
      SELECT count(*) AS total FROM sqlite_master
      WHERE type = 'table' AND name IN (?, ?, ?, ?)
    `)
      .get(...names)?.['total']
    if (present === names.length) return
    this.transaction(() => {
      this.db.exec(this.sql(messageTailSchema))
      this.invalidateHead()
    })
  }

  /** Publish the private schema atomically. Coverage is still absent. */
  initializePackedSchema(beforeWrite: () => void) {
    // The release progress table is the final object in the format.
    if (this.exists(prefix(this.slot) + 'release_progress')) return
    beforeWrite()
    let sqlMs = 0
    let sqlFinished = 0
    this.transaction(() => {
      const started = performance.now()
      this.db.exec(this.sql(`${messageTailSchema}\n${packedReleaseSchema}`))
      sqlFinished = performance.now()
      sqlMs = sqlFinished - started
    })
    return { sqlMs, commitMs: performance.now() - sqlFinished }
  }

  head(): MessageTailHead | undefined {
    const row = this.prepare(
      'SELECT value FROM message_tail_head WHERE id = 1'
    ).get()
    return this.decode<MessageTailHead>(row, checkpoint)
  }

  hasHead(): boolean {
    return (
      this.prepare('SELECT 1 FROM message_tail_head WHERE id = 1').get() !==
      undefined
    )
  }

  seekMetadata(key: number): MessageTailSeekPoint | undefined {
    if (!this.exists(`${prefix(this.slot)}seek_metadata`)) return undefined
    const row = this.prepare(`
      SELECT cursor, epoch, logic, prefix, complete, messages
      FROM message_tail_seek_metadata WHERE key = ?
    `).get(key)
    if (row === undefined) return undefined
    return {
      cursor: Number(row['cursor']),
      ...(typeof row['epoch'] === 'string' ? { epoch: row['epoch'] } : {}),
      logic: String(row['logic']),
      prefix: String(row['prefix']),
      complete: row['complete'] === 1,
      messages: Number(row['messages'])
    }
  }

  readHead(
    check: () => void,
    turn: () => Promise<void>,
    beforeChunk?: () => Promise<void>
  ): Promise<MessageTailHead | undefined> {
    return this.readPoint('head', 'id', 1, check, turn, beforeChunk)
  }

  async checkpointAtOrBefore(
    cursor: number,
    epoch: string,
    newerThan: number,
    check: () => void,
    turn: () => Promise<void>
  ): Promise<MessageTailPoint | undefined> {
    const next = this.prepare(`
      SELECT cursor FROM message_tail_checkpoint WHERE cursor <= ? AND cursor > ?
      ORDER BY cursor DESC LIMIT 1
    `)
    for (;;) {
      check()
      const row = next.get(cursor, newerThan)
      if (row === undefined) break
      const position = Number(row['cursor'])
      try {
        const point = await this.readPoint(
          'checkpoint',
          'cursor',
          position,
          check,
          turn
        )
        if (point?.epoch === epoch && point.sequence?.overflow === false)
          return point
      } catch (error) {
        if (!(error instanceof UnreadableMessageTail)) throw error
      }
      cursor = position - 1
      await turn()
    }
    return undefined
  }

  async readCheckpointBefore(
    message: number,
    check: () => void,
    turn: () => Promise<void>
  ): Promise<MessageTailPoint | undefined> {
    const row = this.prepare(`
      SELECT cursor FROM message_tail_checkpoint WHERE messages < ?
      ORDER BY messages DESC, cursor DESC LIMIT 1
    `).get(message)
    return row === undefined
      ? undefined
      : this.readPoint(
          'checkpoint',
          'cursor',
          Number(row['cursor']),
          check,
          turn
        )
  }

  private async readPoint<T extends MessageTailPoint>(
    table: 'head' | 'checkpoint',
    key: 'id' | 'cursor',
    position: number,
    check: () => void,
    turn: () => Promise<void>,
    beforeChunk?: () => Promise<void>
  ): Promise<T | undefined> {
    if (beforeChunk !== undefined) await beforeChunk()
    const row = this.prepare(
      `SELECT length(value) AS bytes FROM message_tail_${table} WHERE ${key} = ?`
    ).get(position)
    if (row === undefined) return undefined
    const size = Number(row['bytes'])
    const block = 128 * 1024
    const bytes = Buffer.allocUnsafe(size)
    const version =
      size > block ? this.db.prepare('PRAGMA data_version') : undefined
    const before = version?.get()?.['data_version']
    const part = this.prepare(
      `SELECT substr(value, ?, ?) AS bytes FROM message_tail_${table} WHERE ${key} = ?`
    )
    for (let offset = 0; offset < size; offset += block) {
      if (beforeChunk !== undefined) await beforeChunk()
      check()
      const chunk = part.get(offset + 1, block, position)?.['bytes'] as
        | Uint8Array
        | undefined
      if (chunk?.byteLength !== Math.min(block, size - offset))
        throw new UnreadableMessageTail(
          'A message checkpoint changed while it was read.'
        )
      bytes.set(chunk, offset)
      if (offset + block < size) {
        await turn()
      }
    }
    if (before !== version?.get()?.['data_version'])
      throw new UnreadableMessageTail(
        'A legacy checkpoint changed while it was read.'
      )
    const decode = (bytes: Uint8Array): unknown => {
      try {
        return deserialize(bytes)
      } catch (cause) {
        throw new UnreadableMessageTail('Could not decode the message index.', {
          cause
        })
      }
    }
    let value = decode(bytes)
    if (payloadPointer(value)) {
      const id = value.messageTailPayload
      const size = Number(
        this.prepare(`
        SELECT sum(length(bytes)) AS bytes FROM message_tail_payload WHERE payload = ?
      `).get(id)?.['bytes']
      )
      const payload = Buffer.allocUnsafe(size)
      const part = this.prepare(`
        SELECT bytes FROM message_tail_payload WHERE payload = ? AND part = ?
      `)
      for (let offset = 0; offset < size; offset += block) {
        if (beforeChunk !== undefined) await beforeChunk()
        check()
        const chunk = part.get(id, offset)?.['bytes'] as Uint8Array | undefined
        if (chunk?.byteLength !== Math.min(block, size - offset))
          throw new UnreadableMessageTail(
            'A message checkpoint has missing chunks.'
          )
        payload.set(chunk, offset)
        if (offset + block < size) {
          await turn()
        }
      }
      value = decode(payload)
    }
    if (!checkpoint(value as T))
      throw new UnreadableMessageTail('Could not decode the message index.')
    return value as T
  }

  checkpointBefore(message: number): MessageTailPoint | undefined {
    const row = this.prepare(`
      SELECT value FROM message_tail_checkpoint WHERE messages < ?
      ORDER BY messages DESC, cursor DESC LIMIT 1
    `).get(message)
    return this.decode(row, checkpoint)
  }

  seekCheckpointCursor(limit: number): number | undefined {
    const row = this.prepare(`
      SELECT cursor FROM message_tail_checkpoint WHERE cursor <= ?
      ORDER BY cursor DESC LIMIT 1
    `).get(limit)
    return row === undefined ? undefined : Number(row['cursor'])
  }

  readSeekCheckpoint(
    cursor: number,
    check: () => void,
    turn: () => Promise<void>
  ): Promise<MessageTailHead | undefined> {
    return this.readPoint('checkpoint', 'cursor', cursor, check, turn)
  }

  seekAnchor(id: string, through: number): TailMessage | undefined {
    return this.readMessage(
      this.prepare(`
        SELECT * FROM message_tail_message WHERE id = ? AND page <= ?
        ORDER BY number DESC LIMIT 1
      `).get(id, through)
    )
  }

  anchor(
    id: string,
    type?: MessageType,
    through = Number.MAX_SAFE_INTEGER
  ): TailMessage | undefined {
    return this.readMessage(
      this.prepare(`
      SELECT * FROM message_tail_message WHERE id = ? AND number <= ?
      ${type === undefined ? '' : 'AND type = ?'}
      ORDER BY number DESC LIMIT 1
    `).get(...(type === undefined ? [id, through] : [id, through, type]))
    )
  }

  seek(
    side: 'before' | 'after',
    pivot: number,
    offset: number,
    type?: MessageType,
    through = Number.MAX_SAFE_INTEGER
  ): TailMessage | undefined {
    const operator = side === 'before' ? '<' : '>'
    const order = side === 'before' ? 'DESC' : 'ASC'
    return this.readMessage(
      this.prepare(`
      SELECT * FROM message_tail_message WHERE number ${operator} ? AND number <= ?
      ${type === undefined ? '' : 'AND type = ?'}
      ORDER BY number ${order} LIMIT 1 OFFSET ?
    `).get(
        ...(type === undefined
          ? [pivot, through, offset]
          : [pivot, through, type, offset])
      )
    )
  }

  countAfter(pivot: number, through: number, type?: MessageType): number {
    return Number(
      this.prepare(`
      SELECT count(*) AS count FROM message_tail_message
      WHERE number > ? AND number <= ? ${type === undefined ? '' : 'AND type = ?'}
    `).get(
        ...(type === undefined ? [pivot, through] : [pivot, through, type])
      )?.['count'] ?? 0
    )
  }

  hasPublished(version: string): boolean {
    return (
      this.prepare(
        'SELECT 1 FROM message_tail_open WHERE id = 1 AND version = ?'
      ).get(version) !== undefined
    )
  }

  open(version: string): OpenMessageTail | undefined {
    const row = this.prepare(
      'SELECT value FROM message_tail_open WHERE id = 1 AND version = ?'
    ).get(version)
    return this.decode<OpenMessageTail>(
      row,
      value => positions(value) && typeof value.held === 'boolean'
    )
  }

  private decode<T>(
    row: Record<string, unknown> | undefined,
    valid: (value: T) => boolean
  ): T | undefined {
    if (row === undefined) return undefined
    try {
      let value: unknown = deserialize(row['value'] as Uint8Array)
      if (payloadPointer(value)) {
        const parts = this.prepare(`
          SELECT bytes FROM message_tail_payload WHERE payload = ? ORDER BY part
        `).all(value.messageTailPayload)
        value = deserialize(
          Buffer.concat(parts.map(part => part['bytes'] as Uint8Array))
        )
      }
      if (valid(value as T)) return value as T
    } catch (cause) {
      throw new UnreadableMessageTail('Could not decode the message index.', {
        cause
      })
    }
    throw new UnreadableMessageTail('Could not decode the message index.')
  }

  private invalidateHead(): void {
    this.releases().invalidate()
    const head = this.exists(`${prefix(this.slot)}head`)
      ? this.prepare('DELETE FROM message_tail_head WHERE id = 1').run()
      : undefined
    if (this.exists(`${prefix(this.slot)}open`))
      this.prepare('DELETE FROM message_tail_open').run()
    if (head === undefined || head.changes === 0) return

    // Normal advancement leaves the committed prefix intact. Resetting the
    // slot invalidates any readers that captured its previous prefix.
    if (!this.exists(`${prefix(this.slot)}generation`))
      this.db.exec(
        this.sql(`
        CREATE TABLE IF NOT EXISTS message_tail_generation (
          id INTEGER PRIMARY KEY, value INTEGER NOT NULL
        )
      `)
      )
    this.prepare(`
      INSERT INTO message_tail_generation VALUES (1, 1)
      ON CONFLICT(id) DO UPDATE SET value = value + 1
    `).run()
  }

  invalidate(): void {
    this.transaction(() => this.invalidateHead())
  }

  beginClear(): void {
    this.transaction(() => {
      this.invalidateHead()
      this.db.exec(
        this.sql(`
          CREATE TABLE IF NOT EXISTS message_tail_clear (
            id INTEGER PRIMARY KEY
          );
          INSERT OR IGNORE INTO message_tail_clear VALUES (1);
        `)
      )
    })
  }

  hasPendingClear(): boolean {
    return (
      this.exists(prefix(this.slot) + 'clear') &&
      this.prepare('SELECT 1 FROM message_tail_clear WHERE id = 1').get() !==
        undefined
    )
  }

  invalidatePublished(version: string): void {
    this.transaction(() => {
      const active = this.slots()?.['active'] ?? 0
      if (active !== this.slot) return
      const published = this.prepare(
        'SELECT 1 FROM message_tail_open WHERE id = 1 AND version = ?'
      ).get(version)
      if (published !== undefined) this.invalidateHead()
    })
  }

  /** Joins the caller's transaction on the root store. */
  invalidateForRepair(): void {
    if (this.tail !== this.main) {
      // First, so a crash in between cannot leave it looking current.
      this.transaction(() => {
        this.invalidateHead()
        this.other().invalidateHead()
      })
      this.inMain().invalidateForRepair()
      return
    }
    this.invalidateHead()
    this.other().invalidateHead()
    this.at(legacyReleaseCoverageSlot).invalidateHead()
    this.at(releaseCoverageSlot).invalidateHead()
  }

  /** Keep the ordinary tail and its checkpoints while retiring its release cache. */
  retireLegacyReleases(beforeWrite?: () => void) {
    const coverage = this.at(releaseCoverageSlot).releases().published()
    for (const slot of [0, 1, legacyReleaseCoverageSlot] as const) {
      const legacy = this.at(slot).releases()
      const published = legacy.published()
      const table = 'message_tail_packed_v1_retirement'
      const pending =
        this.exists(table) &&
        this.db.prepare(`SELECT 1 FROM ${table} WHERE slot = ?`).get(slot) !==
          undefined
      if (published === undefined && !pending) continue
      if (
        published !== undefined &&
        (coverage === undefined ||
          published.epoch !== coverage.epoch ||
          published.through > coverage.through)
      )
        continue
      beforeWrite?.()
      let chunks = 0
      let sqlMs = 0
      let sqlCpuMs = 0
      let sqlFinished = 0
      this.transaction(() => {
        const started = performance.now()
        const cpuStart = process.threadCpuUsage()
        if (!pending) {
          this.db.exec(
            `CREATE TABLE IF NOT EXISTS ${table} (slot INTEGER PRIMARY KEY)`
          )
          this.db.prepare(`INSERT INTO ${table} VALUES (?)`).run(slot)
        }
        if (published !== undefined) legacy.invalidate()
        // Each delete touches a fixed number of rows and payload chunks.
        // Group as many as fit the measured SQL budget in one durable commit.
        do {
          chunks++
          if (!legacy.trimUnpublished()) {
            this.db.prepare(`DELETE FROM ${table} WHERE slot = ?`).run(slot)
            break
          }
        } while (performance.now() - started < retirementSqlMs)
        sqlFinished = performance.now()
        sqlMs = sqlFinished - started
        const cpu = process.threadCpuUsage(cpuStart)
        sqlCpuMs = (cpu.user + cpu.system) / 1000
      })
      return {
        slot,
        chunks,
        sqlMs,
        sqlCpuMs,
        commitMs: performance.now() - sqlFinished
      }
    }
    return undefined
  }

  trimUnpublishedReleases(keepPayloads = false): boolean {
    let more = false
    this.transaction(() => {
      more = this.releases().trimUnpublished(keepPayloads)
    })
    return more
  }

  /** Stage chunks that a later save publishes with their entries. */
  stageReleasePayloads(payloads: readonly ReleasePayload[]): void {
    if (payloads.length === 0) return
    this.transaction(() => {
      const releases = this.releases()
      for (const { seq, offset, bytes } of payloads)
        releases.stagePayload(seq, offset, bytes)
    })
  }

  /** Remove at most one batch from each retired or abandoned table. */
  clearRows(): boolean {
    let more = false
    this.transaction(() => {
      for (const [table, key] of [
        ['message', 'number'],
        ['checkpoint', 'cursor'],
        ['seek_metadata', 'key'],
        ['release', 'seq'],
        ['release_payload', 'rowid'],
        ['payload', 'rowid'],
        ['payload_ref', 'rowid']
      ] as const) {
        if (!this.exists(prefix(this.slot) + table)) continue
        const limit =
          table.endsWith('payload') || table === 'checkpoint'
            ? 2
            : table === 'release'
              ? 32
              : trimRows
        const result = this.prepare(
          `DELETE FROM message_tail_${table} WHERE ${key} IN
          (SELECT ${key} FROM message_tail_${table} ORDER BY ${key} LIMIT ?)`
        ).run(limit)
        more ||= result.changes === limit
      }
      if (!more && this.hasPendingClear())
        this.prepare('DELETE FROM message_tail_clear WHERE id = 1').run()
    })
    return more
  }

  /**
   * An old typed build could leave its replacement slot staged without a
   * publication. The active slot's visible prefix must remain usable.
   */
  sweepLegacyRows(): boolean {
    if (!this.exists(prefix(this.slot) + 'head')) return false
    if (!this.isActive()) {
      if (this.releases().publishedThrough() !== undefined) {
        this.invalidate()
        return true
      }
      if (!this.hasHead()) return this.clearRows()
    }
    if (!this.exists(prefix(this.slot) + 'release_progress')) return false
    let more = false
    this.transaction(() => {
      more = this.releases().trimUnpublished()
    })
    return more
  }

  /** Scan keys only and remove at most two unreferenced 128 KiB chunks. */
  sweepLegacyPayloads(after: number): number | undefined {
    if (
      !this.exists(prefix(this.slot) + 'payload') ||
      !this.exists(prefix(this.slot) + 'payload_ref')
    )
      return undefined
    let next: number | undefined
    this.transaction(() => {
      const candidates = this.prepare(`
        SELECT part.rowid AS id, NOT EXISTS (
          SELECT 1 FROM message_tail_payload_ref AS ref
          WHERE ref.payload = part.payload
        ) AS orphan
        FROM message_tail_payload AS part WHERE part.rowid > ?
        ORDER BY part.rowid LIMIT 128
      `).all(after)
      const remove = this.prepare(
        'DELETE FROM message_tail_payload WHERE rowid = ?'
      )
      let removed = 0
      for (const row of candidates) {
        next = Number(row['id'])
        if (row['orphan'] === 1) {
          remove.run(next)
          if (++removed === 2) return
        }
      }
      if (candidates.length < 128) next = undefined
    })
    return next
  }

  finishRetirement(): void {
    if (this.retired() === this.slot)
      this.db
        .prepare('UPDATE message_tail_slot SET retired = NULL WHERE id = 1')
        .run()
  }

  trimMessages(messages: number): boolean {
    let more = false
    this.transaction(() => {
      const removed = this.prepare(`
        DELETE FROM message_tail_message WHERE number IN
        (SELECT number FROM message_tail_message WHERE number > ? ORDER BY number LIMIT ?)
      `).run(messages, trimRows).changes
      if (removed > 0) this.db.exec(this.sql('DELETE FROM message_tail_open'))
      more = removed === trimRows
    })
    return more
  }

  private readMessage(
    row: Record<string, unknown> | undefined
  ): TailMessage | undefined {
    if (row === undefined) return undefined
    return {
      number: Number(row['number']),
      id: String(row['id']),
      type: row['type'] as MessageType,
      page: Number(row['page']),
      entry: Number(row['entry'])
    }
  }

  stage(
    messages: readonly TailMessage[],
    releases: readonly TailRelease[] = []
  ): void {
    if (messages.length === 0 && releases.length === 0) return
    this.transaction(() => {
      if (messages.length > 0)
        this.db.exec(this.sql('DELETE FROM message_tail_open'))
      this.writeMessages(messages)
      this.releases().write(releases)
    })
  }

  stagePayload(payload: string, part: number, bytes: Uint8Array): void {
    this.db.exec(
      this.sql(`
      CREATE TABLE IF NOT EXISTS message_tail_payload (
        payload TEXT, part INTEGER, bytes BLOB NOT NULL, PRIMARY KEY (payload, part)
      );
      CREATE TABLE IF NOT EXISTS message_tail_payload_ref (
        cursor INTEGER PRIMARY KEY, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_tail_payload_ref_id
        ON message_tail_payload_ref (payload)
    `)
    )
    const write = () =>
      this.prepare('INSERT INTO message_tail_payload VALUES (?, ?, ?)').run(
        payload,
        part,
        bytes
      )
    if (part !== 0) {
      write()
      return
    }
    // Track the unfinished checkpoint across parking and exit.
    this.transaction(() => {
      this.prepare(
        'INSERT OR REPLACE INTO message_tail_payload_ref VALUES (-2, ?)'
      ).run(payload)
      write()
    })
  }

  stagedPayload(): string | undefined {
    if (!this.exists(prefix(this.slot) + 'payload_ref')) return undefined
    return this.prepare(
      'SELECT payload FROM message_tail_payload_ref WHERE cursor = -2'
    ).get()?.['payload'] as string | undefined
  }

  discardPayload(payload: string): boolean {
    if (!this.exists(prefix(this.slot) + 'payload')) return false
    const removed = this.prepare(`
      DELETE FROM message_tail_payload WHERE rowid IN (
        SELECT rowid FROM message_tail_payload WHERE payload = ? AND
          NOT EXISTS (
            SELECT 1 FROM message_tail_payload_ref WHERE payload = ? AND cursor != -2
          )
        LIMIT 4
      )
    `).run(payload, payload).changes
    if (removed !== 4)
      this.prepare(
        'DELETE FROM message_tail_payload_ref WHERE cursor = -2 AND payload = ?'
      ).run(payload)
    return removed === 4
  }

  save(
    head: MessageTailHead,
    messages: readonly TailMessage[] = [],
    prepared?: Uint8Array | PayloadPointer,
    rawSlots: readonly TailRawSlot[] = [],
    releases?: ReleasePublication
  ): string | undefined {
    let retired: string | undefined
    this.publish(rawSlots, () => {
      this.db.exec(this.sql('DELETE FROM message_tail_open'))
      this.writeMessages(messages)
      if (releases !== undefined) this.releases().publish(releases)
      const checkpoint = head.savedCheckpoint === head.cursor && head.cursor > 0
      // Keep the small admission facts beside the checkpoint and publish
      // them atomically with its payload.
      if (!this.exists(`${prefix(this.slot)}seek_metadata`))
        this.db.exec(
          this.sql(`
          CREATE TABLE IF NOT EXISTS message_tail_seek_metadata (
            key INTEGER PRIMARY KEY, cursor INTEGER NOT NULL, epoch TEXT,
            logic TEXT NOT NULL, prefix TEXT NOT NULL, complete INTEGER NOT NULL,
            messages INTEGER NOT NULL
          )
        `)
        )
      const saveMetadata = this.prepare(`
        INSERT OR REPLACE INTO message_tail_seek_metadata VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      const complete =
        head.sequence?.overflow === false &&
        head.sequence.through === rowEndSequence(head.cursor) &&
        head.checkpoint.order.pending.length === 0
      const saveSeekPoint = (key: number) =>
        saveMetadata.run(
          key,
          head.cursor,
          head.epoch ?? null,
          head.logic,
          head.prefix,
          Number(complete),
          head.messages
        )
      saveSeekPoint(0)
      if (checkpoint) saveSeekPoint(head.cursor)
      const value =
        prepared instanceof Uint8Array ? prepared : serialize(prepared ?? head)
      const payload = payloadPointer(prepared)
        ? prepared.messageTailPayload
        : undefined
      if (this.exists(prefix(this.slot) + 'payload_ref')) {
        const previous = this.prepare(
          'SELECT payload FROM message_tail_payload_ref WHERE cursor = -1'
        ).get()
        retired = previous?.['payload'] as string | undefined
        const update = (cursor: number) => {
          if (payload === undefined)
            this.prepare(
              'DELETE FROM message_tail_payload_ref WHERE cursor = ?'
            ).run(cursor)
          else
            this.prepare(
              'INSERT OR REPLACE INTO message_tail_payload_ref VALUES (?, ?)'
            ).run(cursor, payload)
        }
        update(-1)
        if (checkpoint) update(head.cursor)
        this.prepare(
          'DELETE FROM message_tail_payload_ref WHERE cursor = -2'
        ).run()
        // Retirement may itself park partway through deleting its chunks.
        if (retired !== undefined)
          this.prepare(
            'INSERT INTO message_tail_payload_ref VALUES (-2, ?)'
          ).run(retired)
      }
      this.prepare(
        'INSERT OR REPLACE INTO message_tail_head VALUES (1, ?)'
      ).run(value)
      if (checkpoint)
        this.prepare(
          'INSERT OR REPLACE INTO message_tail_checkpoint VALUES (?, ?, ?)'
        ).run(head.cursor, head.messages, value)
    })
    return retired
  }

  saveOpen(
    version: string,
    tail: OpenMessageTail,
    messages: readonly TailMessage[] = [],
    retire?: MessageTailSlot,
    rawSlots: readonly TailRawSlot[] = [],
    releases?: ReleasePublication
  ): void {
    this.publish(rawSlots, () => {
      this.writeMessages(messages)
      if (releases !== undefined) this.releases().publish(releases)
      this.prepare(
        'INSERT OR REPLACE INTO message_tail_open VALUES (1, ?, ?)'
      ).run(version, serialize(tail))
      if (retire !== undefined) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS message_tail_slot (
            id INTEGER PRIMARY KEY, active INTEGER NOT NULL, retired INTEGER
          )
        `)
        this.db
          .prepare('INSERT OR REPLACE INTO message_tail_slot VALUES (1, ?, ?)')
          .run(this.slot, retire)
        this.at(retire).invalidateHead()
      }
    })
  }

  stageRawSlots(slots: readonly TailRawSlot[]): void {
    this.publish(slots, () => {})
  }

  private publish(slots: readonly TailRawSlot[], write: () => void): void {
    if (slots.length === 0) {
      this.transaction(write)
      return
    }
    if (this.db !== this.main) {
      // Layouts belong to the history, so they go to its store, and first:
      // a checkpoint promises that the rows before it have theirs.
      this.inMain().publish(slots, () => {})
      this.transaction(write)
      return
    }
    const sources = new Map<string | undefined, string>([[undefined, 'main']])
    const attached: string[] = []
    try {
      for (const { file } of slots) {
        if (sources.has(file)) continue
        if (file === undefined || !existsSync(file))
          throw new UnreadableMessageTail('A raw-slot source store is missing.')
        const schema = `tail_source_${sources.size}`
        this.db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(file)
        sources.set(file, schema)
        attached.push(schema)
      }
      this.transaction(() => {
        const statements = new Map<
          string,
          ReturnType<DatabaseSync['prepare']>
        >()
        for (const { file, position, keys } of slots) {
          const schema = sources.get(file)!
          let statement = statements.get(schema)
          if (statement === undefined) {
            statement = this.db.prepare(
              `INSERT OR REPLACE INTO ${schema}.history_raw_slots VALUES (?, ?)`
            )
            statements.set(schema, statement)
          }
          statement.run(position, keys)
        }
        // The checkpoint cursor is the durable layout progress. When a large
        // batch stages layouts early, it still resumes at the previous point.
        write()
      }, slots.length)
    } finally {
      for (const schema of attached) this.db.exec(`DETACH DATABASE ${schema}`)
    }
  }

  private writeMessages(messages: readonly TailMessage[]): void {
    if (messages.length === 0) return
    const save = this.prepare(`
      INSERT INTO message_tail_message VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(number) DO UPDATE SET
        id = excluded.id, type = excluded.type, page = excluded.page, entry = excluded.entry
      WHERE id != excluded.id OR type != excluded.type OR page != excluded.page OR entry != excluded.entry
    `)
    for (const row of messages)
      save.run(row.number, row.id, row.type, row.page, row.entry)
  }

  private transaction(work: () => void, rawSlots = 0): void {
    const save = this.saveTimes?.start()
    let committedSlots = 0
    let where: SaveWhere | undefined
    let pagesBefore: number | undefined
    let phase: 'lock' | 'write' | 'commit' = 'lock'
    try {
      this.db.exec('BEGIN IMMEDIATE')
      save?.phase(phase)
      phase = 'write'
      try {
        work()
        save?.phase(phase)
        phase = 'commit'
        // Timed saves only. The counts are a diagnostic: a failed read never fails the save.
        pagesBefore = save === undefined ? undefined : this.samplePages(this.db)
        this.db.exec('COMMIT')
        committedSlots = rawSlots
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
      // After COMMIT, outside the rollback: a read that fails here cannot undo a durable save.
      if (save !== undefined)
        where = {
          file: this.db === this.main ? 'session' : 'derived',
          pagesBefore,
          pagesAfter: this.samplePages(this.db)
        }
    } finally {
      save?.phase(phase)
      save?.end(committedSlots, where)
    }
  }

  /** The page count, or undefined when it cannot be read. Never throws. */
  private samplePages(db: DatabaseSync): number | undefined {
    try {
      return this.pageCount(db)
    } catch {
      return undefined
    }
  }

  private pageCount(db: DatabaseSync): number {
    return Number(db.prepare('PRAGMA page_count').get()?.['page_count'] ?? 0)
  }
}
