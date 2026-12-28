import type { posix, win32 } from 'node:path'
import { HyperFailure } from '../failure.js'

/**
 * A folder under the user's home, given relative to it, that a vendor's own
 * installer puts its program in. Joined onto the home here; a folder that is
 * absolute or steps out of the home is refused.
 */
export const homeFolder = (
  folder: string,
  home: string,
  paths: typeof posix | typeof win32
): string => {
  const parts = folder.split(/[/\\]/u)
  if (
    folder.length === 0 ||
    paths.isAbsolute(folder) ||
    parts.some(part => part.length === 0 || part === '.' || part === '..')
  ) {
    throw new HyperFailure(
      'invalid-request',
      'The program folder is not valid.'
    )
  }
  return paths.join(home, ...parts)
}
