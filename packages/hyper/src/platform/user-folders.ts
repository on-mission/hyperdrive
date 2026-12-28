import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { hostValue } from './host.js'

// macOS keeps every per-user folder of Hyper's under this one root.
const macosApplicationSupport = (): string =>
  join(homedir(), 'Library', 'Application Support', 'Hyper')

// Windows keeps Hyper's data and state folders under this one root.
const windowsRoot = (): string =>
  join(
    process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'),
    'Hyper'
  )

// A base folder under the XDG base directory spec: the variable's value when
// it is absolute, else `~/<fallback>`. The spec says to ignore a relative or
// empty value, as if unset.
const xdgBase = (
  variable: 'XDG_DATA_HOME' | 'XDG_STATE_HOME',
  fallback: readonly [string, string]
): string => {
  const configured = process.env[variable]
  return configured !== undefined && isAbsolute(configured)
    ? configured
    : join(homedir(), ...fallback)
}

/**
 * Hyper's data folder when the caller names none: Application Support on
 * macOS, `$XDG_DATA_HOME/hyper` (else `~/.local/share/hyper`) on Linux,
 * `%LOCALAPPDATA%\Hyper` on Windows.
 */
export const defaultDataDirectory = (): string =>
  hostValue({
    macos: macosApplicationSupport(),
    linux: join(xdgBase('XDG_DATA_HOME', ['.local', 'share']), 'hyper'),
    windows: windowsRoot()
  })

/**
 * Where Hyper keeps per-user state: `state` under Application Support on
 * macOS, `$XDG_STATE_HOME/hyper` (else `~/.local/state/hyper`) on Linux,
 * `state` under `%LOCALAPPDATA%\Hyper` on Windows.
 */
export const userStateDirectory = (): string =>
  hostValue({
    macos: join(macosApplicationSupport(), 'state'),
    linux: join(xdgBase('XDG_STATE_HOME', ['.local', 'state']), 'hyper'),
    windows: join(windowsRoot(), 'state')
  })
