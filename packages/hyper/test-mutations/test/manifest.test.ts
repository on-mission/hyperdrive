import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import { workspaceRoot } from '../../src/test/workspace-root.js'

const hyper = join(workspaceRoot, 'packages', 'hyper')

const mutations = join(hyper, 'test-mutations')

const Row = z.strictObject({
  patch: z.string().regex(/^[\w.-]+\.patch$/u),
  // Relative to packages/hyper, as run.sh takes it.
  test: z.string().regex(/^src\/\S+\.test\.ts$/u),
  // CI word-splits these into run.sh's NAME=VALUE arguments.
  env: z.record(
    z.string().regex(/^[A-Za-z_]\w*$/u),
    z.string().regex(/^\S+$/u)
  ),
  // run.sh's exit: 0 caught, 1 not caught (the control).
  expect: z.union([z.literal(0), z.literal(1)])
})

const Manifest = z.strictObject({ mutations: z.array(Row).min(1) })

const manifest = Manifest.parse(
  JSON.parse(readFileSync(join(mutations, 'manifest.json'), 'utf8'))
)

const rows = manifest.mutations

describe('manifest.json', () => {
  test('names only test files that exist', () => {
    const missing = rows
      .map(row => row.test)
      .filter(file => !existsSync(join(hyper, file)))
    expect(missing).toEqual([])
  })
})
