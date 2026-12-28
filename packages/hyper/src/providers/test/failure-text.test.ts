import { expect, test } from 'vitest'
import { failureDataSchema } from '../../failure.js'
import { AntigravityFailure } from '../antigravity/failure.js'
import { ClaudeFailure } from '../claude/failure.js'
import { CodexFailure } from '../codex/failure.js'
import { CursorFailure } from '../cursor/failure.js'
import { GrokFailure } from '../grok-cli/failure.js'

test.each([
  ['antigravity', AntigravityFailure.toFailure],
  ['claude', ClaudeFailure.toFailure],
  ['codex', CodexFailure.toFailure],
  ['cursor', CursorFailure.toFailure],
  ['grok-cli', GrokFailure.toFailure]
] as const)('%s keeps a plain string error as its message and raw evidence', (provider, toFailure) => {
  const raw = '  The harness returned plain text.\n'
  expect(failureDataSchema.parse(toFailure(raw))).toMatchObject({
    provider,
    message: raw,
    raw
  })
})
