import {
  identifyProcess,
  type ProcessStartFields,
  processStartOf,
  readProcessStart
} from '../platform/index.js'
import { listProcesses, startOf } from './listing.js'

/** A process as the suite records it: its pid and the start that makes it that process. */
export type ProcessRecord = { pid: number; start: ProcessStartFields }

/** The record for `pid`, or undefined when its start can't be read (it may have ended). */
export const recordOf = async (
  pid: number
): Promise<ProcessRecord | undefined> => {
  const read = await readProcessStart(pid)
  return read.status === 'running'
    ? { pid, start: processStartOf(read.start) }
    : undefined
}

/** Whether the recorded process is still running: the same pid with the same start. */
export const alive = async (record: ProcessRecord): Promise<boolean> =>
  (await identifyProcess({ pid: record.pid, ...record.start })) === 'alive'

/**
 * Whether the recorded process is proven gone. `unknown` (a read that
 * failed) is not gone: a check that a process ended must see it end.
 */
export const gone = async (record: ProcessRecord): Promise<boolean> =>
  (await identifyProcess({ pid: record.pid, ...record.start })) === 'dead'

/** The parent of `pid`, from one process listing, or undefined when it isn't listed. */
export const parentOf = async (pid: number): Promise<number | undefined> =>
  (await listProcesses()).get(pid)?.parent

/** Whether `pid` descends from `ancestor` in one listing. */
export const descendsFrom = async (
  pid: number,
  ancestor: number
): Promise<boolean> => {
  const listing = await listProcesses()
  const seen = new Set<number>()
  for (let at = listing.get(pid)?.parent; at !== undefined; ) {
    if (at === ancestor) return true
    if (seen.has(at) || at <= 1) return false
    seen.add(at)
    at = listing.get(at)?.parent
  }
  return false
}

// A start as a number to order by, within one shape: macOS seconds, Linux
// ticks since boot, Windows FILETIME.
const order = (start: ProcessStartFields): bigint =>
  'created' in start
    ? BigInt(start.created)
    : 'startTicks' in start
      ? BigInt(start.startTicks)
      : BigInt(start.startedAt)

/**
 * Whether `child` can be `parent`'s child: it started no earlier. Windows
 * keeps a dead parent's pid as the parent, so a reused pid would otherwise
 * collect older strangers as children. Unknown starts don't decide.
 */
const startedAfter = (
  child: ProcessStartFields | null | undefined,
  parent: ProcessStartFields | null | undefined
): boolean => child == null || parent == null || order(child) >= order(parent)

/** `roots` and every process under them, from one listing; processes whose start can't be read are left out. */
export const treeOf = async (
  roots: readonly number[]
): Promise<ProcessRecord[]> => {
  const listing = await listProcesses()
  const children = new Map<number, number[]>()
  for (const [pid, { parent }] of listing) {
    const siblings = children.get(parent)
    if (siblings === undefined) children.set(parent, [pid])
    else siblings.push(pid)
  }
  const found = new Map<number, ProcessStartFields | null>()
  const walk = async (pid: number): Promise<void> => {
    if (found.has(pid) || !listing.has(pid)) return
    const start = await startOf(pid, listing)
    found.set(pid, start)
    for (const child of children.get(pid) ?? [])
      if (startedAfter(await startOf(child, listing), start)) await walk(child)
  }
  for (const root of roots) await walk(root)
  return [...found].flatMap(([pid, start]) =>
    start === null ? [] : [{ pid, start }]
  )
}

/**
 * Processes whose recorded parent has ended and whose pid nobody holds now:
 * Windows keeps a dead parent's pid as the child's parent, so these are the
 * recorded processes' orphans (Unix gives orphans a new parent, and finds
 * none). A pid that another process now holds is skipped, so a reused pid's
 * children are never taken for orphans.
 */
export const orphansOf = async (
  records: readonly ProcessRecord[]
): Promise<ProcessRecord[]> => {
  const listing = await listProcesses()
  const ended = new Map(
    records
      .filter(record => !listing.has(record.pid))
      .map(record => [record.pid, record.start])
  )
  const roots: number[] = []
  for (const [pid, entry] of listing) {
    const parent = ended.get(entry.parent)
    if (parent === undefined) continue
    const start = await startOf(pid, listing)
    if (start !== null && startedAfter(start, parent)) roots.push(pid)
  }
  return roots.length === 0 ? [] : treeOf(roots)
}

/**
 * Ends the recorded process and everything under it, deepest first, each
 * only while it is still the process it was: a reused pid is never touched.
 */
export const kill = async (record: ProcessRecord): Promise<void> => {
  if (!(await alive(record))) return
  for (const member of (await treeOf([record.pid])).reverse()) {
    if (!(await alive(member))) continue
    try {
      process.kill(member.pid, 'SIGKILL')
    } catch {}
  }
}
