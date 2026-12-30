import type {
  ChildIdentity,
  Descriptor,
  Identity,
  ProcessStart
} from '../keeper/protocol.gen.js'

type WindowsStart = Extract<ProcessStart, { type: 'windows' }>
type GroupedStart = Exclude<ProcessStart, WindowsStart>

/**
 * A Keeper child's identity. A process group id exists exactly where the OS
 * has process groups, so the start variant decides it.
 */
export type KeeperChild = { pid: number } & (
  | { pgid: number; startedAt: GroupedStart }
  | { pgid: null; startedAt: WindowsStart }
)

/** Read the wire identity into its checked shape, or throw if the two disagree. */
export const keeperChildOf = (child: ChildIdentity): KeeperChild => {
  const { pid, pgid, startedAt } = child
  if (startedAt.type === 'windows') {
    if (pgid !== null && pgid !== undefined)
      throw new Error('A Windows Keeper child has no process group.')
    return { pid, pgid: null, startedAt }
  }
  if (typeof pgid !== 'number')
    throw new Error('A Unix Keeper child has a process group.')
  return { pid, pgid, startedAt }
}

/** A Keeper descriptor whose child identity has been checked. */
export type KeeperDescriptor = Omit<Descriptor, 'child'> & {
  child: KeeperChild | null
}

/** A Keeper identity whose child identity has been checked. */
export type KeeperIdentity = Omit<Identity, 'child'> & {
  child: KeeperChild | null
}

/** Check the child of a descriptor read off the wire or from disk. */
export const keeperDescriptorOf = (
  descriptor: Descriptor
): KeeperDescriptor => ({
  ...descriptor,
  child: descriptor.child == null ? null : keeperChildOf(descriptor.child)
})

/** Check the child of an identity read off the wire. */
export const keeperIdentityOf = (identity: Identity): KeeperIdentity => ({
  ...identity,
  child: identity.child == null ? null : keeperChildOf(identity.child)
})

export const sameStart = (
  a: Identity['keeper']['startedAt'],
  b: Descriptor['keeper']['startedAt']
): boolean => {
  switch (a.type) {
    case 'macos':
      return (
        b.type === 'macos' &&
        a.unixSeconds === b.unixSeconds &&
        a.micros === b.micros
      )
    case 'linux':
      return b.type === 'linux' && a.bootId === b.bootId && a.ticks === b.ticks
    case 'windows':
      return b.type === 'windows' && a.created === b.created
  }
}

export const floorMicros = (created: string): string =>
  `${created.slice(0, -1)}0`

export const processView = (
  child: KeeperChild | KeeperDescriptor['keeper'] | undefined
) => {
  if (child === undefined) return null
  const { pid, startedAt } = child
  // The public process owner uses the whole-second start from ps.
  if (startedAt.type === 'macos')
    return { pid, startedAt: Number(startedAt.unixSeconds) * 1000 }
  // CIM's precision is whole microseconds, so the Keeper's 100 ns FILETIME is
  // floored to it: the decimal with its last digit replaced by 0.
  if (startedAt.type === 'windows')
    return { pid, created: floorMicros(startedAt.created) }
  const startTicks = Number(startedAt.ticks)
  return Number.isSafeInteger(startTicks) && startTicks >= 0
    ? { pid, bootId: startedAt.bootId, startTicks }
    : null
}
