import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { tryit } from 'radash'
import { isErrno } from './errno.js'

// D-Bus escapes a byte in an address value as %XX. A `%` not followed by
// two hex digits is not an address this understands.
const escapedByte = /^%[0-9a-f]{2}$/iu

const decodeBusValue = (value: string): Buffer | null => {
  if (/%(?![0-9a-f]{2})/iu.test(value)) return null
  return Buffer.concat(
    value
      .split(/(%[0-9a-f]{2})/iu)
      .map(part =>
        escapedByte.test(part)
          ? Buffer.from([Number.parseInt(part.slice(1), 16)])
          : Buffer.from(part, 'utf8')
      )
  )
}

// Only a missing path, or a missing folder on the way to it, is gone. A path
// that can't be checked (no permission) may still be live, so it is kept.
const isGone = (path: string | Buffer): boolean => {
  const [error] = tryit(statSync)(path)
  return isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')
}

// The `path=` of one `unix:` bus address, or null for any other address:
// abstract, dir, tmpdir, another transport, or one this can't read.
const busSocketPath = (address: string): Buffer | null => {
  const colon = address.indexOf(':')
  if (colon < 0 || address.slice(0, colon) !== 'unix') return null
  const keys = new Map<string, string>()
  for (const pair of address.slice(colon + 1).split(',')) {
    const equals = pair.indexOf('=')
    if (equals <= 0) return null
    keys.set(pair.slice(0, equals), pair.slice(equals + 1))
  }
  const path = keys.get('path')
  if (path === undefined) return null
  const decoded = decodeBusValue(path)
  return decoded !== null && decoded[0] === 0x2f ? decoded : null
}

// A bus address is dead only when every address in it is a unix socket path
// and none of those paths exists. Anything Hyper can't judge is kept.
const isDeadBusAddress = (value: string): boolean => {
  const addresses = value.split(';').filter(address => address.length > 0)
  if (addresses.length === 0) return false
  const paths = addresses.map(busSocketPath)
  return paths.every(path => path !== null && isGone(path))
}

const busAddressKey = 'DBUS_SESSION_BUS_ADDRESS'
const runtimeFolderKey = 'XDG_RUNTIME_DIR'

const isDeadRuntimeFolder = (value: string): boolean =>
  value.length > 0 && isAbsolute(value) && isGone(value)

/**
 * `env` without a session-bound value whose target no longer exists: a
 * desktop bus address whose sockets are all gone, or a runtime folder that
 * was removed (the session that made them ended). A dead value sends a
 * vendor's keyring lookup to nothing; a live one is how it reaches the
 * user's keyring, so a live value — or one Hyper can't judge — is never
 * dropped. A dropped key is removed, not emptied. `env` is not changed.
 */
export const dropDeadSessionEnvironment = (
  env: Readonly<Record<string, string>>
): Record<string, string> => {
  const kept = { ...env }
  const bus = kept[busAddressKey]
  if (bus !== undefined && isDeadBusAddress(bus)) delete kept[busAddressKey]
  const runtime = kept[runtimeFolderKey]
  if (runtime !== undefined && isDeadRuntimeFolder(runtime)) {
    delete kept[runtimeFolderKey]
  }
  return kept
}
