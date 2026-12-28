import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import {
  type ProcessStartFields,
  processStartOf,
  readProcessStart
} from '../platform/index.js'
import { parseProcStat } from '../platform/linux-process.js'
import { readWindowsSnapshot } from '../platform/windows-process.js'

/** A listed process: its parent, and its start when the listing reads it. */
export type Listed = { parent: number; start: ProcessStartFields | null }

const run = promisify(execFile)

/**
 * Every process's parent, from one listing, with its start where the
 * listing carries it (Windows CIM, Linux /proc); on macOS a start is read
 * when asked (`startOf`). Throws when the list can't be read whole: a check
 * on a partial list could miss a leftover.
 */
export const listProcesses = async (): Promise<ReadonlyMap<number, Listed>> => {
  if (process.platform === 'win32') {
    const read = await readWindowsSnapshot()
    if (!read.complete) throw new Error(`process list: ${read.detail}`)
    return new Map(
      read.processes.map(item => [
        item.pid,
        { parent: item.parentPid, start: { created: item.created } }
      ])
    )
  }
  if (process.platform === 'linux') {
    const bootId = (
      await readFile('/proc/sys/kernel/random/boot_id', 'utf8')
    ).trim()
    const listed = new Map<number, Listed>()
    for (const name of await readdir('/proc')) {
      if (!/^\d+$/u.test(name)) continue
      const stat = await readFile(`/proc/${name}/stat`, 'utf8').catch(
        () => null
      )
      const parsed = stat === null ? null : parseProcStat(stat)
      if (parsed === null) continue // ended while listing
      listed.set(Number(name), {
        parent: parsed.parent,
        start: { bootId, startTicks: parsed.startTicks }
      })
    }
    return listed
  }
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid='], {
    encoding: 'utf8'
  })
  const listed = new Map<number, Listed>()
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const [, pid, parent] = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line) ?? []
    if (pid === undefined || parent === undefined)
      throw new Error(`process list: a ps line did not parse: ${line}`)
    listed.set(Number(pid), { parent: Number(parent), start: null })
  }
  return listed
}

/** A listed process's start: from the listing, else read now (macOS). */
export const startOf = async (
  pid: number,
  listing: ReadonlyMap<number, Listed>
): Promise<ProcessStartFields | null> => {
  const listed = listing.get(pid)?.start
  if (listed != null) return listed
  const read = await readProcessStart(pid)
  return read.status === 'running' ? processStartOf(read.start) : null
}
