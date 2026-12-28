import { win32 } from 'node:path'
import { HyperFailure } from '../failure.js'
import { homeFolder } from './home-folder.js'
import { knownFolders } from './known-folders.js'

/** What the Windows search reads of the machine. */
export type WindowsExecutableHost = {
  /** The `PATH` value, unsplit. */
  readonly path: string | undefined
  home: string
  isFile: (filePath: string) => boolean
}

// Only a native program counts on Windows; the extension decides, there is
// no execute bit to check.
const windowsPrograms = ['.exe', '.com'] as const
const windowsScripts = ['.cmd', '.bat'] as const

const scriptRefused = (found: string): HyperFailure =>
  new HyperFailure(
    'not-installed',
    `Found ${found}, a command script Hyper can't run; install the vendor's native program.`
  )

/** Resolves a Windows executable given by an explicit path. */
export const findWindowsExplicit = (
  explicitPath: string,
  host: WindowsExecutableHost
): string => {
  const filePath = win32.resolve(explicitPath)
  const extension = win32.extname(filePath).toLowerCase()
  if (windowsScripts.some(script => script === extension)) {
    if (host.isFile(filePath)) throw scriptRefused(filePath)
  } else if (extension === '') {
    const found = windowsPrograms
      .map(program => `${filePath}${program}`)
      .find(candidate => host.isFile(candidate))
    if (found !== undefined) return found
  } else if (
    windowsPrograms.some(program => program === extension) &&
    host.isFile(filePath)
  ) {
    return filePath
  }
  throw new HyperFailure('not-installed', 'The executable was not found.')
}

/** Finds a vendor's program by name on Windows: PATH, then the known folders. */
export const findWindowsExecutable = (
  input: { name: string; homeFolders?: readonly string[] },
  host: WindowsExecutableHost
): string => {
  const quoted = /^"(.*)"$/u
  const folders = [
    ...(host.path?.split(win32.delimiter) ?? []).map(folder =>
      folder.replace(quoted, '$1')
    ),
    ...knownFolders({ os: 'windows', home: host.home }),
    ...(input.homeFolders ?? []).map(folder =>
      homeFolder(folder, host.home, win32)
    )
  ].filter(folder => folder.length > 0)
  const candidates = (extensions: readonly string[]): string[] =>
    folders.flatMap(folder =>
      extensions.map(extension =>
        win32.join(folder, `${input.name}${extension}`)
      )
    )
  const program = candidates(windowsPrograms).find(host.isFile)
  if (program !== undefined) return program
  const script = candidates(windowsScripts).find(host.isFile)
  if (script !== undefined) throw scriptRefused(script)
  throw new HyperFailure('not-installed', 'The executable was not found.')
}
