import { existsSync, mkdirSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { deserialize, serialize } from 'node:v8'
import { assertIdentifier } from '../events/id.js'
import type { JsonValue, SessionId } from '../events/values.js'
import { dataFolder } from '../platform/data-folder.js'
import { syncDirectory } from '../platform/file-io.js'
import type { RetainedForkPart } from './retained-fork-reader.js'
import { DurableSessionStore, type HistoryCursor } from './session-store.js'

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
  readonly manifest?: readonly RetainedForkPart<JsonValue>[]
}

type ReceiptReader = (child: SessionId) => ForkReservation | undefined

/**
 * The folder owner serializes recovery with deletion and fork admission.
 * A missing receipt during recovery must mean the child transaction did
 * not commit. An unavailable store must throw instead of returning absent.
 */
export class ForkRetention {
  private readonly db: DatabaseSync
  private readonly readers = new Map<string, number>()

  private readonly root: string

  constructor(root: string) {
    this.root = root
    const path = dataFolder.forkRetention(root)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      this.db.exec(`
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS retained_store (
          id TEXT PRIMARY KEY,
          path TEXT NOT NULL UNIQUE,
          destination TEXT,
          state TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reservation (
          operation TEXT PRIMARY KEY,
          child TEXT NOT NULL UNIQUE,
          value BLOB NOT NULL,
          confirmed INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS retained_reference (
          operation TEXT NOT NULL REFERENCES reservation(operation) ON DELETE CASCADE,
          store TEXT NOT NULL,
          PRIMARY KEY (operation, store)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS retained_pin_reference (
          operation TEXT NOT NULL REFERENCES reservation(operation) ON DELETE CASCADE,
          store TEXT NOT NULL,
          pin TEXT NOT NULL,
          PRIMARY KEY (operation, store, pin)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS reference_pin ON retained_pin_reference(store, pin);
        CREATE TABLE IF NOT EXISTS released_pin (
          store TEXT NOT NULL,
          pin TEXT NOT NULL,
          PRIMARY KEY (store, pin)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS reference_store ON retained_reference(store);
        CREATE INDEX IF NOT EXISTS pending_reservation ON reservation(operation) WHERE confirmed = 0;
      `)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    if (this.readers.size > 0)
      throw new Error('Retained history readers are still open.')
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
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          'INSERT INTO reservation (operation, child, value) VALUES (?, ?, ?)'
        )
        .run(reservation.operation, reservation.child, serialize(reservation))
      const reference = this.db.prepare(
        'INSERT INTO retained_reference VALUES (?, ?)'
      )
      for (const id of new Set(
        reservation.ranges.map(range => range.storeId)
      )) {
        const store = this.physicalStore(id)
        if (store?.state === 'collecting')
          throw new Error('The retained store is being collected.')
        reference.run(reservation.operation, id)
      }
      const addPin = this.db.prepare(
        'INSERT INTO retained_pin_reference VALUES (?, ?, ?) ON CONFLICT DO NOTHING'
      )
      const releasing = this.db.prepare(
        'SELECT 1 FROM released_pin WHERE store = ? AND pin = ?'
      )
      const byBase = new Map(
        reservation.ranges.map(range => [range.base, range])
      )
      for (const part of reservation.manifest ?? []) {
        if (part.kind !== 'range') continue
        const { storeId } = part.range
        if (!isDeepStrictEqual(byBase.get(part.range.base), part.range))
          throw new Error('The retained manifest names an unreserved range.')
        if (releasing.get(storeId, part.pin))
          throw new Error('The retained pin is being collected.')
        addPin.run(reservation.operation, storeId, part.pin)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Reconcile one pending operation, allowing callers to yield between them. */
  recoverNext(
    readReceipt: ReceiptReader,
    discardUnpublished: (reservation: ForkReservation) => void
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
      // Keep ownership while the aborted creation is being discarded.
      // Physical pins are released separately by the durable queue.
      discardUnpublished(expected)
      this.dropReservation(expected)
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
  /** The folder owner registers a fenced physical database before pinning it. */
  registerStore(id: string, directory: string): void {
    assertIdentifier(id, 'Invalid physical store id.')
    const path = relative(this.root, resolve(directory))
    if (!path.startsWith(`sessions${sep}`))
      throw new Error(
        'A retained store must originate in the sessions directory.'
      )
    const prior = this.physicalStore(id)
    if (prior !== undefined) {
      if (prior.path !== path || prior.state !== 'source')
        throw new Error('This physical store already has a different locator.')
      return
    }
    const store = DurableSessionStore.open(directory, { retainedHistory: true })
    try {
      if (store.historyGeneration().id !== id)
        throw new Error(
          'The retained store locator points to a different database.'
        )
      store.fenceRetainedHistory()
    } finally {
      store.close()
    }
    this.db
      .prepare("INSERT INTO retained_store VALUES (?, ?, NULL, 'source')")
      .run(id, path)
  }

  private physicalStore(id: string) {
    const row = this.db
      .prepare(
        'SELECT path, destination, state FROM retained_store WHERE id = ?'
      )
      .get(id)
    return row === undefined
      ? undefined
      : {
          path: String(row['path']),
          destination: row['destination'] as string | null,
          state: row['state'] as 'source' | 'moving' | 'retained' | 'collecting'
        }
  }

  openStore(id: string) {
    const found = this.physicalStore(id)
    if (
      found === undefined ||
      found.state === 'moving' ||
      found.state === 'collecting'
    )
      throw new Error('The retained store is unavailable.')
    const store = DurableSessionStore.open(join(this.root, found.path), {
      retainedHistory: true
    })
    if (store.historyGeneration().id !== id) {
      store.close()
      throw new Error(
        'The retained store locator points to a different database.'
      )
    }
    this.readers.set(id, (this.readers.get(id) ?? 0) + 1)
    let closed = false
    return {
      store,
      close: () => {
        if (closed) return
        store.close()
        closed = true
        const count = this.readers.get(id) ?? 1
        if (count === 1) this.readers.delete(id)
        else this.readers.set(id, count - 1)
      }
    }
  }

  /**
   * The source gate has stopped its writer. The whole physical directory
   * moves with SQLite's sidecars. A retry reconciles the durable intent.
   */
  async retainStore(id: string): Promise<boolean> {
    const record = this.physicalStore(id)
    if (record === undefined || record.state === 'collecting')
      throw new Error('The retained store is unavailable.')
    if (record.state === 'retained') return true
    if (this.readers.has(id)) return false
    const destination =
      record.destination ??
      relative(this.root, dataFolder.retainedStore(this.root, id))
    const nested = this.db
      .prepare(
        'SELECT 1 FROM retained_store WHERE substr(path, 1, ?) = ? LIMIT 1'
      )
      .get(record.path.length + 1, record.path + sep)
    if (nested !== undefined)
      throw new Error(
        'Move registered descendant stores before moving their parent.'
      )
    const source = join(this.root, record.path)
    const target = join(this.root, destination)
    this.db
      .prepare(
        "UPDATE retained_store SET state = 'moving', destination = ? WHERE id = ?"
      )
      .run(destination, id)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    if (existsSync(source)) {
      if (existsSync(target))
        throw new Error('Both paths exist for a retained store move.')
      await rename(source, target)
    }
    if (!existsSync(target))
      throw new Error('Neither path exists for a retained store move.')
    const store = DurableSessionStore.open(target, { retainedHistory: true })
    try {
      if (store.historyGeneration().id !== id)
        throw new Error('The retained store move reached a different database.')
    } finally {
      store.close()
    }
    await syncDirectory(dirname(source))
    await syncDirectory(dirname(target))
    this.db
      .prepare(
        "UPDATE retained_store SET path = ?, destination = NULL, state = 'retained' WHERE id = ?"
      )
      .run(destination, id)
    return true
  }

  /** Release only after the durable child receipt has been removed. */
  forget(reservation: ForkReservation, readReceipt: ReceiptReader): void {
    if (readReceipt(reservation.child) !== undefined)
      throw new Error('The retained fork still has a creation receipt.')
    this.dropReservation(reservation)
  }

  private dropReservation(reservation: ForkReservation): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(`
        INSERT INTO released_pin
        SELECT ref.store, ref.pin
        FROM retained_pin_reference ref JOIN reservation USING (operation)
        JOIN retained_store backing ON backing.id = ref.store
        WHERE ref.operation = ? AND reservation.child = ?
          AND NOT EXISTS (
            SELECT 1 FROM retained_pin_reference others
            WHERE others.store = ref.store AND others.pin = ref.pin
              AND others.operation <> ref.operation
          )
        ON CONFLICT DO NOTHING
      `)
        .run(reservation.operation, reservation.child)
      this.db
        .prepare('DELETE FROM reservation WHERE operation = ? AND child = ?')
        .run(reservation.operation, reservation.child)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Collect at most one bounded pin batch after the last local reader. */
  collectPinBatch(id: string): boolean {
    if (this.readers.has(id)) return false
    const pending = this.db
      .prepare(
        'SELECT pin FROM released_pin WHERE store = ? ORDER BY pin LIMIT 1'
      )
      .get(id)
    if (pending === undefined) return false
    const pin = String(pending['pin'])
    const lease = this.openStore(id)
    try {
      if (lease.store.releaseRetainedPinBatch(pin))
        this.db
          .prepare('DELETE FROM released_pin WHERE store = ? AND pin = ?')
          .run(id, pin)
    } finally {
      lease.close()
    }
    return true
  }

  async collectStore(id: string): Promise<boolean> {
    const record = this.physicalStore(id)
    if (record === undefined) return true
    if (
      (record.state !== 'retained' && record.state !== 'collecting') ||
      this.readers.has(id) ||
      this.db
        .prepare('SELECT 1 FROM retained_reference WHERE store = ? LIMIT 1')
        .get(id)
    )
      return false
    this.db
      .prepare("UPDATE retained_store SET state = 'collecting' WHERE id = ?")
      .run(id)
    const directory = join(this.root, record.path)
    await rm(directory, { recursive: true, force: true })
    await syncDirectory(dirname(directory))
    this.db.prepare('DELETE FROM released_pin WHERE store = ?').run(id)
    this.db
      .prepare(
        "DELETE FROM retained_store WHERE id = ? AND state = 'collecting'"
      )
      .run(id)
    return true
  }
}
