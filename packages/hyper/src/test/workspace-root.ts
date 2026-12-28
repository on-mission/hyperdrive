import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const start = fileURLToPath(new URL('.', import.meta.url))

const nearestWorkspace = (folder: string): string => {
  if (dirname(folder) === folder) {
    throw new Error(`No pnpm-workspace.yaml above ${start}`)
  }
  if (existsSync(join(folder, 'pnpm-workspace.yaml'))) return folder
  return nearestWorkspace(dirname(folder))
}

/**
 * The nearest folder above this file holding `pnpm-workspace.yaml`: the
 * workspace root, however deep the tests that name paths from it sit.
 */
export const workspaceRoot = nearestWorkspace(start)
