import { readdir, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { parallel, tryit } from 'radash'
import { errnoCodeOf, isErrno } from './errno.js'

// How Hyper finds a port's listener on Linux: the kernel's socket tables
// (`/proc/net/tcp`, `/proc/net/tcp6`) name each listening socket's inode,
// and the `socket:[<inode>]` links under `/proc/<pid>/fd` name the process
// that holds it. One attributable listener is that process; none is none;
// several, or one that can't be attributed, is unreadable.
//
// Another user's fd folders can't be read, so their listening sockets can't be
// attributed and read as unreadable. The tables cover only this network
// namespace, so `none` never means "free to use".

/**
 * The one process holding the port's listening socket, or why not. `reason`
 * is for a failure cause only; it is not a contract to branch on.
 */
export type LinuxListenerFinding =
  | { status: 'found'; pid: number }
  | 'none'
  | { status: 'unreadable'; reason: string }

export type LinuxListenerLookup = {
  /**
   * `port` is a TCP port, 1–65535; `listeningProcess` checks it first.
   * `unreadable` as soon as `signal` aborts, even while a read under the
   * proc root has not returned; the walk stops at its next read.
   */
  find: (port: number, signal?: AbortSignal) => Promise<LinuxListenerFinding>
}

const unreadable = (reason: string): LinuxListenerFinding => ({
  status: 'unreadable',
  reason
})

const deadlineExpired = unreadable('lookup deadline expired')

// A failed read's errno (`EACCES`, …), or `failed` when it has none.
const errnoOf = (error: unknown): string => errnoCodeOf(error) ?? 'failed'

// `st` in the socket tables: 0A is TCP_LISTEN.
const listenState = '0A'

// `sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode`.
// The local address is hex — 8 digits for IPv4, 32 for IPv6 — then the port
// as 4 hex digits, big-endian.
const rowSlot = /^\d+:$/u
const localAddress = /^(?:[0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4})$/iu
const socketState = /^[0-9A-F]{2}$/iu
const inodeNumber = /^\d+$/u

/**
 * The inodes of every socket listening on `port` in one socket table, at any
 * local address, or null when the text is not a socket table. A table with
 * only its header has no listeners. Inode 0 is returned as read; it names no
 * socket, and the caller decides what that means.
 */
export const listeningInodes = (
  tableText: string,
  port: number
): ReadonlySet<string> | null => {
  const [header, ...rows] = tableText.split('\n')
  const columns = header?.trim().split(/\s+/u) ?? []
  if (!columns.includes('local_address') || !columns.includes('inode')) {
    return null
  }
  const inodes = new Set<string>()
  for (const row of rows) {
    if (row.trim().length === 0) continue
    const fields = row.trim().split(/\s+/u)
    const [slot, local, , state] = fields
    const inode = fields[9]
    const address = localAddress.exec(local ?? '')
    if (
      !rowSlot.test(slot ?? '') ||
      address?.[1] === undefined ||
      !socketState.test(state ?? '') ||
      inode === undefined ||
      !inodeNumber.test(inode)
    ) {
      return null
    }
    if (
      state?.toUpperCase() === listenState &&
      Number.parseInt(address[1], 16) === port
    ) {
      inodes.add(inode)
    }
  }
  return inodes
}

// A table's listening inodes. A missing table is `missing`, so the caller
// decides whether absence is acceptable; anything else unread — an aborted
// read included — or unparsed is unreadable, saying which table and why.
const readTable = async (
  procRoot: string,
  name: 'tcp' | 'tcp6',
  port: number,
  signal: AbortSignal
): Promise<
  | { status: 'read'; inodes: ReadonlySet<string> }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: string }
> => {
  const [error, text] = await tryit(() =>
    readFile(join(procRoot, 'net', name), { encoding: 'utf8', signal })
  )()
  if (error !== undefined) {
    return isErrno(error, 'ENOENT')
      ? { status: 'missing' }
      : {
          status: 'unreadable',
          reason: `${name} table unreadable: ${errnoOf(error)}`
        }
  }
  const inodes = listeningInodes(text, port)
  return inodes === null
    ? { status: 'unreadable', reason: `${name} table unparsed` }
    : { status: 'read', inodes }
}

const socketLink = /^socket:\[(\d+)\]$/u

// Which of `inodes` this pid holds. A folder or link that can't be read —
// another user's process, or one that exited mid-scan — holds nothing. Once
// `stopped`, the rest of the folder is not read and what was found so far is
// returned; the caller's answer is already `unreadable`.
const heldInodes = async (
  procRoot: string,
  pid: string,
  inodes: ReadonlySet<string>,
  stopped: () => boolean
): Promise<ReadonlySet<string>> => {
  const held = new Set<string>()
  const fdFolder = join(procRoot, pid, 'fd')
  const [error, fds] = await tryit(() => readdir(fdFolder))()
  if (error !== undefined) return held
  for (const fd of fds) {
    if (stopped()) return held
    const [linkError, target] = await tryit(() =>
      readlink(join(fdFolder, fd))
    )()
    if (linkError !== undefined) continue
    const inode = socketLink.exec(target)?.[1]
    if (inode !== undefined && inodes.has(inode)) held.add(inode)
  }
  return held
}

// How many processes' fd folders are read at once. A busy host has thousands
// of processes and many more descriptors; a few at a time keeps the scan from
// flooding the I/O pool.
const scanConcurrency = 8

const isPidName = (name: string): boolean => /^[1-9]\d*$/u.test(name)

// Never aborts: a lookup given no signal runs to its end.
const noDeadline = (): AbortSignal => new AbortController().signal

export const createLinuxListenerLookup = (input: {
  procRoot: string
}): LinuxListenerLookup => {
  const scan = async (
    port: number,
    signal: AbortSignal
  ): Promise<LinuxListenerFinding> => {
    const v4 = await readTable(input.procRoot, 'tcp', port, signal)
    // IPv6 may be compiled out of the kernel; IPv4 never is.
    if (v4.status === 'missing') return unreadable('tcp table missing')
    if (v4.status === 'unreadable') return unreadable(v4.reason)
    const v6 = await readTable(input.procRoot, 'tcp6', port, signal)
    if (v6.status === 'unreadable') return unreadable(v6.reason)
    const inodes = new Set([
      ...v4.inodes,
      ...(v6.status === 'missing' ? [] : v6.inodes)
    ])
    if (inodes.size === 0) return 'none'
    if (inodes.has('0')) return unreadable('a listening socket has inode 0')

    if (signal.aborted) return deadlineExpired
    const [error, names] = await tryit(() => readdir(input.procRoot))()
    if (error !== undefined) {
      return unreadable(`proc unlisted: ${errnoOf(error)}`)
    }
    const pids = names.filter(isPidName)
    const owners = new Set<number>()
    const attributed = new Set<string>()
    // A second owner already makes the answer `unreadable`; reading the rest
    // of the fd folders can't change it. `parallel` takes no signal, so each
    // worker checks before it starts and between links.
    const stopped = (): boolean => signal.aborted || owners.size > 1
    await parallel(scanConcurrency, pids, async pid => {
      if (stopped()) return
      const held = await heldInodes(input.procRoot, pid, inodes, stopped)
      if (held.size === 0) return
      owners.add(Number(pid))
      for (const inode of held) attributed.add(inode)
    })
    if (signal.aborted) return deadlineExpired
    if (owners.size > 1) return unreadable('several processes own the port')
    if (attributed.size !== inodes.size) {
      return unreadable('a listening socket no readable process holds')
    }
    const [pid] = [...owners]
    return pid === undefined
      ? unreadable('a listening socket no readable process holds')
      : { status: 'found', pid }
  }

  const find = async (
    port: number,
    signal: AbortSignal = noDeadline()
  ): Promise<LinuxListenerFinding> => {
    if (signal.aborted) return deadlineExpired
    // A read under /proc can block (a process stuck in the kernel), and a
    // blocked read never reaches the walk's next check; the deadline answers
    // without it.
    const expiry: { release: () => void } = { release: () => undefined }
    const expired = new Promise<LinuxListenerFinding>(resolve => {
      const onAbort = (): void => resolve(deadlineExpired)
      signal.addEventListener('abort', onAbort, { once: true })
      expiry.release = () => signal.removeEventListener('abort', onAbort)
    })
    try {
      return await Promise.race([scan(port, signal), expired])
    } finally {
      expiry.release()
    }
  }

  return { find }
}
