import { join, resolve } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { dataDirectoryArg } from '../arguments.js'

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

const pretend = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform
  })
}

afterEach(() => {
  vi.unstubAllEnvs()
  if (hostPlatform !== undefined)
    Object.defineProperty(process, 'platform', hostPlatform)
})

// The CLI asks @on-mission/hyperdrive for the default rather than deciding; on Linux
// that is Hyper's folder under the XDG data folder.
test('on Linux the default data folder is under XDG_DATA_HOME', () => {
  pretend('linux')
  const dataHome = resolve('/x/data')
  vi.stubEnv('XDG_DATA_HOME', dataHome)
  expect(dataDirectoryArg(undefined)).toBe(join(dataHome, 'hyper'))
})

test('on Windows the default data folder is Hyper under LOCALAPPDATA', () => {
  pretend('win32')
  vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\x\\AppData\\Local')
  expect(dataDirectoryArg(undefined)).toMatch(/AppData[\\/]Local[\\/]Hyper$/u)
})
