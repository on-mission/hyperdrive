import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { assertIdentifier } from '../events/id.js'
import type { TurnId } from '../events/turn-id.js'
import { syncDirectory } from '../platform/file-io.js'
import { isErrno } from '../platform/index.js'
import { sliceWork } from './work.js'

/** Place the immutable transcript before committing a marker that names it. */
export const writeSummaryTranscript = async (input: {
  sessionDirectory: string
  compactionId: string
  collapsedTurns: { from: TurnId; to: TurnId }
  lines: readonly Record<string, unknown>[]
}): Promise<string> => {
  assertIdentifier(input.compactionId, 'The compaction id is not valid.')
  const directory = join(input.sessionDirectory, 'transcripts')
  const name = `${input.compactionId}-${input.collapsedTurns.from}-to-${input.collapsedTurns.to}.jsonl`
  const path = join(directory, name)
  const temporary = join(directory, `.${name}.${randomUUID()}.tmp`)
  const budget = sliceWork()
  const rows: string[] = []
  for (const line of input.lines) {
    rows.push(`${JSON.stringify(line)}\n`)
    const pause = budget()
    if (pause !== undefined) await pause
  }
  const content = rows.join('')

  await mkdir(directory, { recursive: true, mode: 0o700 })
  await syncDirectory(input.sessionDirectory)
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await link(temporary, path)
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error
      if ((await readFile(path, 'utf8')) !== content)
        throw new Error(
          'The compaction transcript already exists with different contents.'
        )
    }
    await syncDirectory(directory)
    return path
  } finally {
    // The final name may already be durable even when publication reports an error.
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}
