import { execFile, spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { TestProject } from 'vitest/node'
import { keeperBinaryName } from '../platform/host.js'
import { leaseKeeper } from './keeper-lease.mjs'

declare module 'vitest' {
  interface ProvidedContext {
    hyperKeeperBinary: string | null
  }
}

export const setup = async (project: TestProject) => {
  const source = await keeperSource()
  if (source === null) {
    project.provide('hyperKeeperBinary', null)
    return
  }
  const keeper = await leaseKeeper(source)
  project.provide('hyperKeeperBinary', keeper.binary)
  return keeper.stop
}

const keeperSource = async (): Promise<string | null> => {
  const override = process.env['HYPER_KEEPER_TEST_BINARY']
  if (override !== undefined) return resolve(override)

  const cargo = [
    process.env['CARGO'] ?? 'cargo',
    join(homedir(), '.cargo/bin/cargo')
  ].find(command => spawnSync(command, ['--version']).status === 0)
  if (cargo === undefined) return null

  const crate = fileURLToPath(new URL('../../../../keeper/', import.meta.url))
  const target = join(crate, 'target')
  await promisify(execFile)(cargo, [
    'build',
    '--locked',
    '--bin',
    'hyper-keeper',
    '--manifest-path',
    join(crate, 'Cargo.toml'),
    '--target-dir',
    target
  ])
  return join(target, 'debug', keeperBinaryName())
}
