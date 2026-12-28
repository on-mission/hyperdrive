import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  keeperBinaryName,
  keeperLaunchKind,
  localListenAddress,
  localSocketRoot
} from '../index.js'

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

afterEach(() => {
  if (hostPlatform !== undefined)
    Object.defineProperty(process, 'platform', hostPlatform)
})

const pretend = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform
  })
}

test('Windows addresses are pipe names that fit Keeper; Unix keeps its socket paths', () => {
  pretend('win32')
  const root = localSocketRoot('0123456789abcdef')
  expect(root).toMatch(/^\\\\\.\\pipe\\hyper-keeper-[0-9a-f]{16}-$/u)
  expect(localSocketRoot('fedcba9876543210')).not.toBe(root)
  const tool = localListenAddress(root, `tools-${'a'.repeat(24)}`)
  expect(tool.startsWith(root)).toBe(true)
  expect(tool.slice(root.length)).not.toContain('\\')
  expect(Buffer.byteLength(tool)).toBeLessThanOrEqual(103)
  expect([keeperBinaryName(), keeperLaunchKind()]).toEqual([
    'hyper-keeper.exe',
    'wmi'
  ])

  pretend('linux')
  expect(localSocketRoot('0123456789abcdef')).toBe(
    join('/tmp', `hyper-keeper-${process.getuid?.() ?? 0}-0123456789abcdef`)
  )
  expect(localListenAddress('/tmp/root', 'tools-x')).toBe(
    join('/tmp/root', 'tools-x.sock')
  )
  expect([keeperBinaryName(), keeperLaunchKind()]).toEqual([
    'hyper-keeper',
    'fd'
  ])
})
