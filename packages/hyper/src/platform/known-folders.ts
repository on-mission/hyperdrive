import { posix, win32 } from 'node:path'
import type { HostOperatingSystem } from './host.js'

/**
 * The folders vendor installers put programs in that a running process's PATH
 * may not list, so they are appended to it and searched after it.
 */
export const knownFolders = (input: {
  os: HostOperatingSystem
  home: string
}): readonly string[] =>
  input.os === 'windows'
    ? [win32.join(input.home, '.local', 'bin')]
    : [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        posix.join(input.home, '.local', 'bin')
      ]
