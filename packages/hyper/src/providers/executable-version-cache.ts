import { statSync } from 'node:fs'
import { tryit } from 'radash'

type ExecutableVersionStamp = {
  changedAtMs: number
  device: number
  inode: number
  modifiedAtMs: number
  size: number
}

const executableStamp = (path: string): ExecutableVersionStamp | null => {
  const [statError, stat] = tryit(() => statSync(path))()
  if (statError !== undefined || stat === undefined) return null
  return {
    changedAtMs: stat.ctimeMs,
    device: stat.dev,
    inode: stat.ino,
    modifiedAtMs: stat.mtimeMs,
    size: stat.size
  }
}

const sameStamp = (
  left: ExecutableVersionStamp,
  right: ExecutableVersionStamp
): boolean =>
  left.changedAtMs === right.changedAtMs &&
  left.device === right.device &&
  left.inode === right.inode &&
  left.modifiedAtMs === right.modifiedAtMs &&
  left.size === right.size

type ExecutableVersionCache<T> = {
  peek: (path: string) => T | undefined
  read: (path: string, read: () => Promise<T>) => Promise<T>
  refresh: (path: string, read: () => Promise<T>) => Promise<T>
}

/**
 * Holds one version read while the executable's file stays unchanged: stat,
 * compare, read, store. `refresh` always reads and replaces a kept result with
 * the stamp taken before the read. A rejected or unstatable result clears a
 * held entry for that path; an entry for another path is left alone. A read
 * that throws leaves the held entry unchanged and rethrows. The caller states,
 * through `keep`, which results are worth holding.
 * A refresh prevents earlier reads from storing stale results after it starts.
 *
 * The cache sees only the file at the path it is given. A launcher or wrapper
 * whose own file is unchanged can hide a change of what it launches, for as
 * long as a result is held.
 *
 * Name the cached type at the call: nothing here can infer it.
 */
export const createExecutableVersionCache = <T = never>(input: {
  keep: (result: T) => boolean
}): ExecutableVersionCache<T> => {
  const { keep } = input
  const cache: {
    held: { path: string; stamp: ExecutableVersionStamp; result: T } | null
    generation: number
  } = { held: null, generation: 0 }
  const peek = (path: string): T | undefined => {
    const stamp = executableStamp(path)
    const held = cache.held
    return stamp !== null && held?.path === path && sameStamp(held.stamp, stamp)
      ? held.result
      : undefined
  }
  return {
    peek,
    read: async (path, read) => {
      const stamp = executableStamp(path)
      const held = cache.held
      if (stamp !== null && held?.path === path && sameStamp(held.stamp, stamp))
        return held.result
      const generation = cache.generation
      const result = await read()
      if (generation === cache.generation && stamp !== null && keep(result)) {
        cache.held = { path, stamp, result }
      }
      return result
    },
    refresh: async (path, read) => {
      cache.generation += 1
      const generation = cache.generation
      const stamp = executableStamp(path)
      const result = await read()
      if (generation === cache.generation) {
        if (stamp !== null && keep(result)) {
          cache.held = { path, stamp, result }
        } else if (cache.held?.path === path) {
          cache.held = null
        }
      }
      return result
    }
  }
}
