import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'

export type HostLock = { readonly epoch: number; release(): void }

const busy = (error: unknown): boolean =>
  error instanceof Error && 'errcode' in error && error.errcode === 5

export const acquireHostLock = async (
  directory: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ lock: HostLock } | { heldBy: { pid: number | null } }> => {
  signal?.throwIfAborted()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(directory, 'host-lock.sqlite'))
  const deadline = performance.now() + timeoutMs
  let held = false
  try {
    for (;;) {
      try {
        // A SQLite RESERVED lock is maintained by the kernel and held for
        // this connection's lifetime. SQLite opens its Unix fds close-on-exec.
        lock.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if (!busy(error)) throw error
        const left = deadline - performance.now()
        if (left <= 0) {
          // PID is advisory. The kernel lock is the authority.
          let pid: number | null = null
          const generations = new DatabaseSync(
            join(directory, 'host-generation.sqlite')
          )
          try {
            const owner = generations
              .prepare('SELECT epoch, pid FROM owner')
              .get()
            if (typeof owner?.['pid'] === 'number') pid = owner['pid']
          } catch {
            // The owner can still be initializing its generation.
          } finally {
            generations.close()
          }
          return { heldBy: { pid } }
        }
        await setTimeout(Math.min(25, left), undefined, { signal })
      }
    }
    // Generation commits independently while the host lock remains held.
    const generations = new DatabaseSync(
      join(directory, 'host-generation.sqlite')
    )
    let epoch: number
    try {
      generations.exec(
        'CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY, epoch INTEGER, pid INTEGER)'
      )
      const row = generations
        .prepare(`
        INSERT INTO owner VALUES (1, 1, ?)
        ON CONFLICT(id) DO UPDATE SET epoch = epoch + 1, pid = excluded.pid
        RETURNING epoch
      `)
        .get(process.pid)
      epoch = Number(row?.['epoch'])
      if (!Number.isSafeInteger(epoch))
        throw new Error('Invalid host generation.')
    } finally {
      generations.close()
    }
    held = true
    let released = false
    return {
      lock: {
        epoch,
        release() {
          if (released) return
          released = true
          lock.close()
        }
      }
    }
  } finally {
    if (!held) lock.close()
  }
}
