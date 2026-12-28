import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tryit } from 'radash'
import {
  type JsonValue,
  jsonValueSchema,
  parseJsonText
} from '../events/json.js'
import { isErrno } from './index.js'

/**
 * Fsyncs a directory so a new or replaced name in it survives a crash. On
 * Windows it does nothing: Node cannot open a directory there, and NTFS
 * journals metadata.
 */
export const syncDirectory = async (directory: string): Promise<void> => {
  if (process.platform === 'win32') return
  const handle = await open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Replaces `filePath` with `content`. The temporary file is synced before
 * the rename, and the directory is synced after it, so a crash cannot
 * leave the new name pointing at unrecovered bytes.
 */
export const writeAtomic = async (
  filePath: string,
  content: string
): Promise<void> => {
  const directory = dirname(filePath)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.${basename(filePath)}.${process.pid}.tmp`)
  const handle = await open(temporary, 'w', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await chmod(temporary, 0o600)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporary, filePath)
  await chmod(filePath, 0o600)
  await syncDirectory(directory)
}

/**
 * A JSON file read from disk. `json` is any JSON value; the caller parses
 * it with the schema that owns the file.
 */
export type JsonFile =
  | { status: 'missing' }
  | { status: 'corrupt'; cause: Error }
  | { status: 'found'; json: JsonValue }

export const readJson = async (filePath: string): Promise<JsonFile> => {
  const [error, text] = await tryit(() => readFile(filePath, 'utf8'))()
  if (error !== undefined) {
    if (isErrno(error, 'ENOENT')) return { status: 'missing' }
    return { status: 'corrupt', cause: error }
  }
  const [parseError, json] = tryit(() => parseJsonText(text))()
  if (parseError !== undefined) {
    return { status: 'corrupt', cause: parseError }
  }
  const parsed = jsonValueSchema.safeParse(json)
  if (!parsed.success) return { status: 'corrupt', cause: parsed.error }
  return { status: 'found', json: parsed.data }
}
