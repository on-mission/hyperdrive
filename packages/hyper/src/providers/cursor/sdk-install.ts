import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { hostPlatformTag } from '../../platform/index.js'
import type { RunInProcess } from '../install.js'
import { CursorFailure } from './failure.js'
import { cursorProviderId } from './provider-id.js'

export const sdkVersion = '1.6.1'

/** Last SDK pin that shipped before tool-approval wiring; still honored if present. */
const legacySdkVersions = ['1.5.5'] as const

const sdkRoot = (providerDirectory: string): string =>
  join(providerDirectory, 'sdk')

const versionInstalled = (
  providerDirectory: string,
  version: string
): boolean => {
  try {
    const dir = join(sdkRoot(providerDirectory), version)
    return (
      readFileSync(join(dir, 'complete'), 'utf8').trim() === version &&
      existsSync(
        join(dir, 'node_modules', '@cursor', 'sdk', 'dist', 'esm', 'index.js')
      )
    )
  } catch {
    return false
  }
}

/** Active SDK tree under the provider directory, preferring the current pin. */
export const installedSdkVersion = (
  providerDirectory: string
): string | null => {
  if (versionInstalled(providerDirectory, sdkVersion)) return sdkVersion
  for (const version of legacySdkVersions) {
    if (versionInstalled(providerDirectory, version)) return version
  }
  return null
}

export const sdkSupportsToolApproval = (version: string): boolean =>
  version === sdkVersion

const packages = {
  '@cursor/sdk': [
    '1.6.1',
    'O89phXQoxJYW1r+l/r9lvw00HrrUL0GQ3o4v2C29CchZxZ+zgyK7XC3iYGp0Y1+sd0xy3syqOxWK/7mOLnuEVA=='
  ],
  '@cursor/sdk-linux-x64': [
    '1.6.1',
    'NoWHr6tfBpay3IxZ8NCD12Mr5I0uGZhBCSHUxXKOWegpZwbmCma1rei8KrvFPsUySQMqFB1UfXWow9pJ9OWvLQ=='
  ],
  '@cursor/sdk-linux-arm64': [
    '1.6.1',
    'PM4ncl9gndM5Sp5HGJ04i0H6Sas1PRHU5MBtyKRWhxtuzuH5xHqWdNlghxpjY/8cV9dbUqimul7F71/yVAYKbw=='
  ],
  '@cursor/sdk-darwin-x64': [
    '1.6.1',
    '9QEZ9eGkFT+9UI6JKZ7LZ1XHkTTwFKkJhtuCf7JIY41weTNTtrJcqm2P6/jRoHv5cwjTvDlPtLB3+Jb0pr5xvg=='
  ],
  '@cursor/sdk-darwin-arm64': [
    '1.6.1',
    '4l0AqMjGQ6Fi6VOpdC9OzF0gJcMO/7jtGwVI4HgMolQkEmmyEXBVljc8nikYdp4LMCo6sW9EOdgjPn89C8IXmA=='
  ],
  '@cursor/sdk-win32-x64': [
    '1.6.1',
    'Cbg6ertHocwP13KCamxYGxAcMzHEQRvvzw/R0+Id4SEkJP1BFUO5yQkXf5L2pZkAy1Zle3p0raIa+GPTtSDZhA=='
  ],
  '@statsig/js-client': [
    '3.31.0',
    'LFa5E0LjT6sTfZv3sNGoyRLSZ1078+agdgOA+Vm1ecjG+KbSOfBLTW7hMwimrJ29slRwbYDzbtKaPJo/R37N2g=='
  ],
  '@statsig/client-core': [
    '3.31.0',
    'SuxQD6TmVszPG7FoMKwTk/uyBuVFk7XnxI3T/E0uyb7PL7GNjONtfsoh+NqBBVUJVse0CUeSFfgJPoZy1ZOslQ=='
  ],
  zod: [
    '4.1.12',
    'JInaHOamG8pt5+Ey8kGmdcAcg3OL9reK8ltczgHTAwNhMys/6ThXHityHxVV2p3fkw/c+MAvBHFVYHFZDmjMCQ=='
  ]
} as const

export type PackageName = keyof typeof packages

// A package's name without its scope, as npm names its tarball:
// `@cursor/sdk` is `sdk`, `zod` is `zod`.
const unscopedName = (name: PackageName): string =>
  name.slice(name.lastIndexOf('/') + 1)

export const platformPackage = (
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture
): PackageName => {
  const name = `@cursor/sdk-${platform}-${arch}`
  if (!(name in packages) || !name.startsWith('@cursor/sdk-'))
    throw CursorFailure.thrown('provider-unavailable', undefined, {
      message: 'Unsupported Cursor SDK platform.'
    })
  return name as PackageName
}

export const sdkDirectory = (providerDirectory: string): string => {
  const version = installedSdkVersion(providerDirectory)
  if (version === null)
    throw CursorFailure.thrown('not-installed', undefined, {
      message: 'Cursor SDK is not installed.'
    })
  return join(sdkRoot(providerDirectory), version)
}

const sdkEntryForVersion = (
  providerDirectory: string,
  version: string
): string =>
  join(
    sdkRoot(providerDirectory),
    version,
    'node_modules',
    '@cursor',
    'sdk',
    'dist',
    'esm',
    'index.js'
  )

/** Single pick of installed SDK version and its ESM entry file. */
export const resolveInstalledSdk = (
  providerDirectory: string
): { version: string; entry: string } => {
  const version = installedSdkVersion(providerDirectory)
  if (version === null) {
    throw CursorFailure.thrown('not-installed', undefined, {
      message: 'Cursor SDK is not installed.'
    })
  }
  const entry = sdkEntryForVersion(providerDirectory, version)
  if (!existsSync(entry)) {
    throw CursorFailure.thrown('not-installed', undefined, {
      message: `Cursor SDK entry is missing: ${entry}`
    })
  }
  return { version, entry }
}

export const sdkEntry = (providerDirectory: string): string =>
  resolveInstalledSdk(providerDirectory).entry

export const sdkInstalled = (providerDirectory: string): boolean =>
  installedSdkVersion(providerDirectory) !== null

export const verifyTarball = (name: PackageName, body: Buffer): void => {
  const actual = createHash('sha512').update(body).digest('base64')
  if (actual !== packages[name][1])
    throw new Error('SDK package integrity mismatch.')
}

export const validateTarballEntries = (body: Buffer): void => {
  const tar = gunzipSync(body)
  const cursor = { offset: 0 }
  while (cursor.offset + 512 <= tar.length) {
    const header = tar.subarray(cursor.offset, cursor.offset + 512)
    if (header.every(byte => byte === 0)) return
    const field = (start: number, end: number): string =>
      header.toString('utf8', start, end).split('\0', 1)[0] ?? ''
    const name = field(0, 100)
    const prefix = field(345, 500)
    const path = prefix === '' ? name : `${prefix}/${name}`
    const type = header[156]
    const sizeText = field(124, 136).trim()
    const size = /^[0-7]+$/u.test(sizeText) ? Number.parseInt(sizeText, 8) : NaN
    if (
      path === '' ||
      path.startsWith('/') ||
      path.startsWith('\\') ||
      /^[a-zA-Z]:/u.test(path) ||
      path.split(/[\\/]/u).includes('..') ||
      (type !== 0 && type !== 48 && type !== 53) ||
      !Number.isSafeInteger(size) ||
      cursor.offset + 512 + Math.ceil(size / 512) * 512 > tar.length
    )
      throw new Error('Unsafe SDK package archive entry.')
    cursor.offset += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error('Invalid SDK package archive.')
}

const extract = (
  archive: string,
  destination: string,
  signal: AbortSignal
): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      'tar',
      ['-xzf', archive, '--strip-components=1', '-C', destination],
      {
        stdio: 'ignore',
        windowsHide: true,
        signal
      }
    )
    child.once('error', reject)
    child.once('exit', code =>
      code === 0
        ? resolve()
        : reject(new Error('SDK package extraction failed.'))
    )
  })

export const installSdk =
  (
    providerDirectory: string,
    platform: NodeJS.Platform = hostPlatformTag().platform,
    arch: NodeJS.Architecture = hostPlatformTag().arch,
    download: typeof fetch = fetch
  ): RunInProcess =>
  async ({ signal, progress }) => {
    const chosen: PackageName[] = [
      '@cursor/sdk',
      platformPackage(platform, arch),
      '@statsig/js-client',
      '@statsig/client-core',
      'zod'
    ]
    const root = join(providerDirectory, 'sdk')
    await mkdir(root, { recursive: true })
    const temporary = await mkdtemp(join(root, '.install-'))
    try {
      for (const name of chosen) {
        if (signal.aborted) throw signal.reason
        const [version] = packages[name]
        const short = unscopedName(name)
        const url = `https://registry.npmjs.org/${name}/-/${short}-${version}.tgz`
        progress(`Downloading ${name}@${version}`)
        const response = await download(url, { signal })
        if (!response.ok) throw new Error('SDK package download failed.')
        const body = Buffer.from(await response.arrayBuffer())
        verifyTarball(name, body)
        validateTarballEntries(body)
        const archive = join(temporary, `${short}.tgz`)
        await writeFile(archive, body)
        const destination = join(temporary, 'node_modules', name)
        await mkdir(destination, { recursive: true })
        await extract(archive, destination, signal)
        await rm(archive)
        progress(`Verified ${name}@${version}`)
      }
      await writeFile(join(temporary, 'complete'), sdkVersion)
      const target = join(sdkRoot(providerDirectory), sdkVersion)
      if (versionInstalled(providerDirectory, sdkVersion)) return
      await rm(target, {
        recursive: true,
        force: true
      })
      await rename(temporary, target)
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

export type CursorSdkModule = {
  Agent: {
    create: (options: unknown) => Promise<{
      agentId: string
      close: () => void
      send: Function
      getUsage: () => Promise<unknown>
    }>
    resume: (
      id: string,
      options: unknown
    ) => Promise<{
      agentId: string
      close: () => void
      send: Function
      getUsage: () => Promise<unknown>
    }>
    disposeLocalStores: () => Promise<void>
  }
  Cursor: {
    auth: {
      status: () => Promise<unknown>
      login: (input: unknown) => Promise<unknown>
    }
    models: { list: () => Promise<unknown> }
  }
  RateLimitError: new (...args: unknown[]) => Error
  AuthenticationError: new (...args: unknown[]) => Error
}

/** Loads exactly the given SDK ESM entry (must exist on disk). */
export const loadCursorSdkFromEntry = async (
  entryPath: string
): Promise<CursorSdkModule> => {
  if (!existsSync(entryPath)) {
    throw CursorFailure.thrown('not-installed', undefined, {
      message: `Cursor SDK entry is missing: ${entryPath}`
    })
  }
  const entryUrl = pathToFileURL(entryPath)
  return import(/* @vite-ignore */ entryUrl.href).then(
    module => module as CursorSdkModule
  )
}
