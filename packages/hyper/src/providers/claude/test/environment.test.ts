import { afterEach, expect, test } from 'vitest'
import { ClaudeEnvironment } from '../environment.js'

test.each([
  {
    name: 'a user who turned that wait off keeps their choice',
    base: { MCP_CONNECTION_NONBLOCKING: '1' },
    expected: '1'
  }
])('$name', ({ base, expected }) => {
  expect(ClaudeEnvironment.forSession(base)).toMatchObject({
    MCP_CONNECTION_NONBLOCKING: expected
  })
})

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
afterEach(() => {
  if (hostPlatform !== undefined)
    Object.defineProperty(process, 'platform', hostPlatform)
})

test('on Windows a Path the SDK provides counts as its PATH', () => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: 'win32'
  })
  const env = ClaudeEnvironment.forSpawn(
    { Path: 'C:\\provided' },
    { PATH: 'C:\\session', SESSION_ONLY: '1' }
  )
  expect(env).toMatchObject({ PATH: 'C:\\provided' })
  expect(env).not.toHaveProperty('SESSION_ONLY')
})
