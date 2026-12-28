import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localSocketRoot } from '../platform/host.js'

/**
 * Where tests make their temp folders: `/tmp`, whose short path keeps Unix
 * socket paths within their limit, and the system temp folder on Windows.
 */
export const testTempRoot = (): string =>
  process.platform === 'win32' ? tmpdir() : '/tmp'

/**
 * A socket root for a test's temp folder: a folder inside it on Unix, so it
 * goes away with the folder, and a pipe-name prefix on Windows.
 */
export const testSocketRoot = (root: string, name = 'socket'): string =>
  process.platform === 'win32'
    ? localSocketRoot(
        createHash('sha256').update(join(root, name)).digest('hex').slice(0, 16)
      )
    : join(root, name)

/**
 * The environment for a test agent that runs the Node executable: empty on
 * Unix, and on Windows the one variable a Windows program needs to start.
 */
export const testAgentEnvironment = (): Record<string, string> => {
  const systemRoot = process.env['SystemRoot']
  return systemRoot === undefined ? {} : { SystemRoot: systemRoot }
}
