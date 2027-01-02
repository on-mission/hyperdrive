import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { deserialize, serialize } from 'node:v8'
import type { SessionId } from '../events/values.js'
import { dataFolder } from '../platform/data-folder.js'
import type { HistoryCursor } from './session-store.js'

export type RetainedForkRange = {
  readonly storeId: string
  readonly generation: string | null
  readonly first: number
  readonly last: number
  readonly base: number
  readonly through?: HistoryCursor
}

export type RetainedMetadataTable = 'bindings' | 'replacements' | 'promotion'

export type RetainedHistoryPreimage = {
  binding: string | null
  source: string | null
  seq: number | null
  display: Uint8Array | null
  raw: Uint8Array | null
  codec: number | null
}

export type ForkReservation = {
  readonly operation: string
  readonly child: SessionId
  readonly ranges: readonly RetainedForkRange[]
}

type ReceiptReader = (child: SessionId) => ForkReservation | undefined

/**
 * The folder owner serializes recovery with deletion and fork admission.
 * A missing receipt during recovery must mean the child transaction did
 * not commit. An unavailable store must throw instead of returning absent.
 */
export class ForkRetention {
  private readonly db: DatabaseSync

  constructor(root: string) {
    const path = dataFolder.forkRetention(root)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      this.db.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS reservation (
          operation TEXT PRIMARY KEY,
          child TEXT NOT NULL UNIQUE,
          value BLOB NOT NULL,
          confirmed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS pending_reservation ON reservation(operation) WHERE confirmed = 0;
      `)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  reserve(reservation: ForkReservation): void {
    const prior = this.db
      .prepare('SELECT value FROM reservation WHERE operation = ?')
      .get(reservation.operation)
    if (prior !== undefined) {
      if (
        !isDeepStrictEqual(
          deserialize(prior['value'] as Uint8Array),
          reservation
        )
      )
        throw new Error(
          'The fork operation already reserved a different prefix.'
        )
      return
    }
    this.db
      .prepare(
        'INSERT INTO reservation (operation, child, value) VALUES (?, ?, ?)'
      )
      .run(reservation.operation, reservation.child, serialize(reservation))
  }

  /** Reconcile one pending operation, allowing callers to yield between them. */
  recoverNext(
    readReceipt: ReceiptReader,
    release: (reservation: ForkReservation) => void
  ): boolean {
    const row = this.db
      .prepare(
        'SELECT operation, value FROM reservation WHERE confirmed = 0 ORDER BY operation LIMIT 1'
      )
      .get()
    if (row === undefined) return false
    const operation = String(row['operation'])
    const expected = deserialize(row['value'] as Uint8Array) as ForkReservation
    const receipt = readReceipt(expected.child)
    if (receipt === undefined) {
      // Keep the reservation until pin release succeeds. Release is idempotent.
      release(expected)
      this.db
        .prepare(
          'DELETE FROM reservation WHERE operation = ? AND confirmed = 0'
        )
        .run(operation)
    } else {
      if (!isDeepStrictEqual(receipt, expected))
        throw new Error(
          'The retained fork receipt disagrees with its reservation.'
        )
      this.db
        .prepare('UPDATE reservation SET confirmed = 1 WHERE operation = ?')
        .run(operation)
    }
    return true
  }
}
