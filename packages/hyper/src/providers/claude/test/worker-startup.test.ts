import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

test('a worker startup failure writes its SDK error to stderr', () => {
  const worker = fileURLToPath(new URL('../worker-main.ts', import.meta.url))
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', worker, '/nonexistent-claude-sdk-test'],
    { encoding: 'utf8', env: process.env }
  )
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Claude Agent SDK is not installed')
  expect(JSON.parse(result.stdout)).toMatchObject({
    kind: 'error',
    message: 'Claude Agent SDK is not installed.',
    error: {
      name: 'HyperFailure',
      message: 'Claude Agent SDK is not installed.',
      kind: 'not-installed'
    }
  })
})
