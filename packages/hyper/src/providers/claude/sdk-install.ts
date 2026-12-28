import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import type {
  createSdkMcpServer,
  deleteSession,
  forkSession,
  query
} from '@anthropic-ai/claude-agent-sdk'
import type { RunInProcess } from '../install.js'
import { ClaudeFailure } from './failure.js'

export const sdkVersion = '0.3.337'

const packages = {
  '@anthropic-ai/claude-agent-sdk': [
    '0.3.337',
    'hYyN5haRBmiYwIoGeOfpZ7NiboSXBk7rK1rUwzIMagiLXqJEiCjIw5ifZzg1OwhFwdSEcPnDJbX5vTuUq7QIyQ=='
  ]
} as const

export type PackageName = keyof typeof packages

export type ClaudeSdkModule = {
  query: typeof query
  forkSession: typeof forkSession
  deleteSession: typeof deleteSession
  createSdkMcpServer: typeof createSdkMcpServer
}

export const sdkDirectory = (providerDirectory: string): string =>
  join(providerDirectory, 'sdk', sdkVersion)

export const sdkEntry = (providerDirectory: string): string =>
  join(
    sdkDirectory(providerDirectory),
    'node_modules',
    '@anthropic-ai',
    'claude-agent-sdk',
    'sdk.mjs'
  )

export const sdkInstalled = (providerDirectory: string): boolean => {
  try {
    return (
      readFileSync(
        join(sdkDirectory(providerDirectory), 'complete'),
        'utf8'
      ) === sdkVersion && existsSync(sdkEntry(providerDirectory))
    )
  } catch {
    return false
  }
}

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

const readTarball = async (
  response: Response,
  signal: AbortSignal
): Promise<Buffer> => {
  if (response.body === null) return Buffer.from(await response.arrayBuffer())
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  try {
    while (true) {
      if (signal.aborted) throw signal.reason
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

/**
 * Installs `@anthropic-ai/claude-agent-sdk` into `<providerDirectory>/sdk/<version>`
 * without fetching any platform native-binary tarballs.
 */
export const installSdk =
  (providerDirectory: string, download: typeof fetch = fetch): RunInProcess =>
  async ({ signal, progress }) => {
    if (sdkInstalled(providerDirectory)) return
    const name: PackageName = '@anthropic-ai/claude-agent-sdk'
    const root = join(providerDirectory, 'sdk')
    await mkdir(root, { recursive: true })
    const temporary = await mkdtemp(join(root, '.install-'))
    try {
      if (signal.aborted) throw signal.reason
      const [version] = packages[name]
      const short = name.split('/').at(-1) ?? name
      const url = `https://registry.npmjs.org/${name}/-/${short}-${version}.tgz`
      progress(`Downloading ${name}@${version}`)
      const response = await download(url, { signal })
      if (!response.ok) throw new Error('SDK package download failed.')
      const body = await readTarball(response, signal)
      verifyTarball(name, body)
      validateTarballEntries(body)
      const archive = join(temporary, `${short}.tgz`)
      await writeFile(archive, body)
      const destination = join(temporary, 'node_modules', name)
      await mkdir(destination, { recursive: true })
      await extract(archive, destination, signal)
      await rm(archive)
      progress(`Verified ${name}@${version}`)
      await writeFile(join(temporary, 'complete'), sdkVersion)
      if (sdkInstalled(providerDirectory)) return
      await rm(sdkDirectory(providerDirectory), {
        recursive: true,
        force: true
      })
      await rename(temporary, sdkDirectory(providerDirectory))
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

const loaded = new Map<string, Promise<ClaudeSdkModule>>()

/**
 * Loads `{ query, forkSession, createSdkMcpServer }` from the on-demand SDK directory,
 * or from the workspace package when `providerDirectory` is `null` (unit tests).
 */
export const loadClaudeSdk = async (
  providerDirectory: string | null
): Promise<ClaudeSdkModule> => {
  if (providerDirectory === null) {
    const specifier = ['@anthropic-ai', 'claude-agent-sdk'].join('/')
    return (await import(/* @vite-ignore */ specifier)) as ClaudeSdkModule
  }
  if (!sdkInstalled(providerDirectory)) {
    throw ClaudeFailure.thrown(
      'not-installed',
      'Claude Agent SDK is not installed.'
    )
  }
  const existing = loaded.get(providerDirectory)
  if (existing !== undefined) return existing
  const pending = (async (): Promise<ClaudeSdkModule> => {
    const entryUrl = pathToFileURL(sdkEntry(providerDirectory)).href
    return (await import(/* @vite-ignore */ entryUrl)) as ClaudeSdkModule
  })().catch(error => {
    if (loaded.get(providerDirectory) === pending)
      loaded.delete(providerDirectory)
    throw error
  })
  loaded.set(providerDirectory, pending)
  return pending
}
