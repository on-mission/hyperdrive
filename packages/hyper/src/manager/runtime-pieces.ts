import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { HyperFailure } from '../failure.js'

/** The npm package that carries the Keeper for this platform. */
export const keeperPackageName = (
  platform: string = process.platform,
  arch: string = process.arch
): string => `@on-mission/hyperdrive-keeper-${platform}-${arch}`

/** Finds a package's package.json from Hyper's own location; undefined when it is not installed. */
export type PackageLookup = (name: string) => string | undefined

const fromHyper: PackageLookup = name => {
  try {
    return createRequire(import.meta.url).resolve(`${name}/package.json`)
  } catch {
    return undefined
  }
}

/**
 * The Keeper to start: the consumer's path, else the platform package's
 * binary. Neither is checked here; a path that cannot run fails when Keeper starts.
 */
export const keeperBinaryFor = (
  explicit: string | undefined,
  lookup: PackageLookup = fromHyper,
  platform: string = process.platform,
  arch: string = process.arch
): string => {
  if (explicit !== undefined) return resolve(explicit)
  const name = keeperPackageName(platform, arch)
  const manifest = lookup(name)
  if (manifest === undefined)
    throw new HyperFailure(
      'not-installed',
      `No Keeper for ${platform}-${arch}: ${name} is not installed next to @on-mission/hyperdrive. Install it, or pass keeperBinary.`
    )
  return join(
    dirname(manifest),
    'bin',
    platform === 'win32' ? 'hyper-keeper.exe' : 'hyper-keeper'
  )
}

export type NodeRuntime = {
  execPath: string
  versions: Readonly<Record<string, string | undefined>>
}

const notNode = ['electron', 'bun', 'deno'] as const

const runtimeNames: Record<(typeof notNode)[number], string> = {
  electron: 'Electron',
  bun: 'Bun',
  deno: 'Deno'
}

/**
 * The Node that runs workers and relays: the consumer's path, else this
 * process's own executable when it is Node.
 */
export const nodeBinaryFor = (
  explicit: string | undefined,
  runtime: NodeRuntime = process
): string => {
  if (explicit !== undefined) return resolve(explicit)
  const other = notNode.find(name => runtime.versions[name] !== undefined)
  if (other !== undefined)
    throw new HyperFailure(
      'not-installed',
      `Hyper runs its workers with Node, and this process is ${runtimeNames[other]} (process.execPath is the ${runtimeNames[other]} executable). Pass nodeBinary.`
    )
  return runtime.execPath
}
