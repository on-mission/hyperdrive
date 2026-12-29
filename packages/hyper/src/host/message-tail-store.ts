import type { DatabaseSync } from 'node:sqlite'
import { deserialize, serialize } from 'node:v8'
import type { SharedProjectionCheckpoint } from '../events/projection.js'
import type { SequencedProjectionCheckpoint } from '../events/sequenced-projection.js'
import { messageTailSchema } from './store-migrations/12-message-tail.js'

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

export type TailMessage = TailPosition & {
  number: number
  id: string
  type: 'message.user' | 'text.completed'
}

type MessageType = TailMessage['type']

export class UnreadableMessageTail extends Error {}

const positions = (value: MessageTailPositions | undefined): boolean =>
  value != null &&
  Number.isSafeInteger(value.cursor) &&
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
      (value.sequence.lastSeq === null ||
        Number.isSafeInteger(value.sequence.lastSeq)) &&
      typeof value.sequence.overflow === 'boolean'))

/** The session-wide message index lives beside the turn index in the root store. */
export class MessageTailStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  ensure(): void {
    const present = this.db
      .prepare(`
      SELECT count(*) AS total FROM sqlite_master WHERE type = 'table' AND name IN (
        'message_tail_head', 'message_tail_open', 'message_tail_checkpoint', 'message_tail_message'
      )
    `)
      .get()?.['total']
    if (present === 4) return
    this.transaction(() => {
      this.db.exec(messageTailSchema)
      this.db.exec(
        'DELETE FROM message_tail_head; DELETE FROM message_tail_open; DELETE FROM message_tail_checkpoint; DELETE FROM message_tail_message;'
      )
    })
  }

  head(): MessageTailHead | undefined {
    const row = this.db
      .prepare('SELECT value FROM message_tail_head WHERE id = 1')
      .get()
    return this.decode<MessageTailHead>(row, checkpoint)
  }

  hasHead(): boolean {
    return (
      this.db.prepare('SELECT 1 FROM message_tail_head WHERE id = 1').get() !==
      undefined
    )
  }

  checkpointBefore(message: number): MessageTailPoint | undefined {
    const row = this.db
      .prepare(`
      SELECT value FROM message_tail_checkpoint WHERE messages < ?
      ORDER BY messages DESC, cursor DESC LIMIT 1
    `)
      .get(message)
    return this.decode(row, checkpoint)
  }

  anchor(id: string, type?: MessageType): TailMessage | undefined {
    return this.readMessage(
      this.db
        .prepare(`
      SELECT * FROM message_tail_message WHERE id = ? ${type === undefined ? '' : 'AND type = ?'}
      ORDER BY number DESC LIMIT 1
    `)
        .get(...(type === undefined ? [id] : [id, type]))
    )
  }

  seek(
    side: 'before' | 'after',
    pivot: number,
    offset: number,
    type?: MessageType
  ): TailMessage | undefined {
    const operator = side === 'before' ? '<' : '>'
    const order = side === 'before' ? 'DESC' : 'ASC'
    return this.readMessage(
      this.db
        .prepare(`
      SELECT * FROM message_tail_message WHERE number ${operator} ? ${type === undefined ? '' : 'AND type = ?'}
      ORDER BY number ${order} LIMIT 1 OFFSET ?
    `)
        .get(...(type === undefined ? [pivot, offset] : [pivot, type, offset]))
    )
  }

  open(version: string): OpenMessageTail | undefined {
    const row = this.db
      .prepare(
        'SELECT value FROM message_tail_open WHERE id = 1 AND version = ?'
      )
      .get(version)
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
      const value = deserialize(row['value'] as Uint8Array) as T
      if (valid(value)) return value
    } catch (cause) {
      throw new UnreadableMessageTail('Could not decode the message index.', {
        cause
      })
    }
    throw new UnreadableMessageTail('Could not decode the message index.')
  }

  invalidate(): void {
    this.transaction(() =>
      this.db.exec(
        'DELETE FROM message_tail_head; DELETE FROM message_tail_open;'
      )
    )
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

  stage(messages: readonly TailMessage[]): void {
    if (messages.length === 0) return
    this.transaction(() => {
      this.db.exec('DELETE FROM message_tail_open')
      this.writeMessages(messages)
    })
  }

  save(
    head: MessageTailHead,
    reset: boolean,
    messages: readonly TailMessage[] = []
  ): void {
    this.transaction(() => {
      this.db.exec('DELETE FROM message_tail_open')
      if (reset)
        this.db.exec(`
        DELETE FROM message_tail_message;
        DELETE FROM message_tail_checkpoint;
      `)
      this.writeMessages(messages)
      const value = serialize(head)
      this.db
        .prepare('INSERT OR REPLACE INTO message_tail_head VALUES (1, ?)')
        .run(value)
      if (head.savedCheckpoint === head.cursor && head.cursor > 0)
        this.db
          .prepare(
            'INSERT OR REPLACE INTO message_tail_checkpoint VALUES (?, ?, ?)'
          )
          .run(head.cursor, head.messages, value)
    })
  }

  saveOpen(
    version: string,
    tail: OpenMessageTail,
    messages: readonly TailMessage[] = []
  ): void {
    this.transaction(() => {
      this.writeMessages(messages)
      this.db
        .prepare('DELETE FROM message_tail_message WHERE number > ?')
        .run(tail.messages)
      this.db
        .prepare('INSERT OR REPLACE INTO message_tail_open VALUES (1, ?, ?)')
        .run(version, serialize(tail))
    })
  }

  private writeMessages(messages: readonly TailMessage[]): void {
    if (messages.length === 0) return
    const save = this.db.prepare(`
      INSERT INTO message_tail_message VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(number) DO UPDATE SET
        id = excluded.id, type = excluded.type, page = excluded.page, entry = excluded.entry
      WHERE id != excluded.id OR type != excluded.type OR page != excluded.page OR entry != excluded.entry
    `)
    for (const row of messages)
      save.run(row.number, row.id, row.type, row.page, row.entry)
  }

  private transaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      work()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
