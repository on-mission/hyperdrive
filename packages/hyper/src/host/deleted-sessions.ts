import { mkdir, open, readdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tryit } from 'radash'
import { z } from 'zod'
import { identifierSchema } from '../events/id.js'
import { parseJsonText } from '../events/json.js'
import { dataFolder } from '../platform/data-folder.js'
import { syncDirectory } from '../platform/file-io.js'
import { isErrno } from '../platform/index.js'
import { settingsSchema } from '../providers/catalogue.js'
import {
  type HyperVendorSession,
  savedHistoryRecordSchema
} from '../usage/history.js'

/**
 * One binding of a deleted session: its provider, every vendor id it had,
 * and its selection's settings. Usage history still counts the vendor's
 * records of these sessions as Hyper's, so deleting a conversation never
 * rewrites what was spent.
 */
const deletedBindingSchema = z.object({
  provider: identifierSchema,
  vendorIds: z.array(z.string().min(1)),
  settings: settingsSchema,
  usage: z.array(savedHistoryRecordSchema).optional()
}) satisfies z.ZodType<HyperVendorSession>

export type DeletedBinding = z.infer<typeof deletedBindingSchema>

/**
 * Every deleted session's bindings, oldest first. Only appended to; a line
 * that cannot be read is passed over, so one bad write costs only itself.
 */
export const readDeletedBindings = async (
  dataDirectory: string,
  onRejected?: (line: number, reason: string) => void
): Promise<DeletedBinding[]> => {
  const [error, text] = await tryit(() =>
    readFile(dataFolder.deletedSessions(dataDirectory), 'utf8')
  )()
  if (error !== undefined) {
    if (isErrno(error, 'ENOENT')) return []
    throw error
  }
  return text.split('\n').flatMap((line, index) => {
    if (line.length === 0) return []
    const [parseError, json] = tryit(() => parseJsonText(line))()
    if (parseError !== undefined) {
      onRejected?.(index + 1, String(parseError))
      return []
    }
    const parsed = deletedBindingSchema.safeParse(json)
    if (parsed.success) return [parsed.data]
    onRejected?.(index + 1, parsed.error.message)
    return []
  })
}

// A logical line may need several writes. Serialize them for a host's log.
const appending = new Map<string, Promise<void>>()

/** Adds a deleted session's bindings, one line each, before it is removed. */
export const appendDeletedBindings = async (
  dataDirectory: string,
  bindings: readonly DeletedBinding[]
): Promise<void> => {
  if (bindings.length === 0) return
  const file = dataFolder.deletedSessions(dataDirectory)
  const append = async () => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const preserve = bindings.some(binding => binding.usage !== undefined)
    const handle = await open(file, 'a+', 0o600)
    try {
      const { size } = await handle.stat()
      const tail = Buffer.alloc(1)
      if (size > 0) await handle.read(tail, 0, 1, size - 1)
      // Separate a write interrupted by a previous process from this line.
      const prefix = size > 0 && tail[0] !== 10 ? '\n' : ''
      await handle.appendFile(
        prefix +
          bindings.map(binding => `${JSON.stringify(binding)}\n`).join(''),
        'utf8'
      )
      await handle.chmod(0o600)
      if (preserve) await handle.sync()
    } finally {
      await handle.close()
    }
    if (preserve) await syncDirectory(dirname(file))
  }
  const pending = (appending.get(file) ?? Promise.resolve()).then(
    append,
    append
  )
  appending.set(file, pending)
  try {
    await pending
  } finally {
    if (appending.get(file) === pending) appending.delete(file)
  }
}

/** Removes every deleted session's folder a delete could not finish. */
export const sweepDeletedSessions = async (
  dataDirectory: string,
  onFailure: (name: string, error: Error) => void
): Promise<void> => {
  const directory = dataFolder.sessions(dataDirectory)
  const [error, names] = await tryit(() => readdir(directory))()
  if (error !== undefined) {
    if (isErrno(error, 'ENOENT')) return
    throw error
  }
  for (const name of names.filter(dataFolder.isDeletedSession)) {
    const [removeError] = await tryit(() =>
      rm(join(directory, name), { recursive: true, force: true })
    )()
    if (removeError !== undefined) onFailure(name, removeError)
  }
}
