import type { DatabaseSync } from 'node:sqlite'
import { serialize } from 'node:v8'
import { encodeSavedValue } from '../saved-value.js'

const portable = Buffer.from('HYPJ')

/** Writes a value back in the encoding it was read in. */
export const encodeLike = (original: Uint8Array, value: unknown): Uint8Array =>
  portable.every((byte, index) => original[index] === byte)
    ? encodeSavedValue(value)
    : serialize(value)

/** Whether the store has the table. */
export const exists = (db: DatabaseSync, table: string): boolean =>
  db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) !== undefined
