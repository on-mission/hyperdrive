import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { takeClaudeMcpEnvironment } from '../worker-environment.js'

test('takes MCP credentials out of the worker environment and delivers them to the configured child', () => {
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HYPER_CLAUDE_MCP_ENV: JSON.stringify({
      server: { TOKEN: 'fixture-private' }
    })
  }
  const servers = takeClaudeMcpEnvironment(environment)
  expect(environment['HYPER_CLAUDE_MCP_ENV']).toBeUndefined()
  const child = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(process.env.TOKEN || "")'],
    { env: { ...environment, ...servers['server'] }, encoding: 'utf8' }
  )
  expect(child.status).toBe(0)
  expect(child.stdout).toBe('fixture-private')
})
