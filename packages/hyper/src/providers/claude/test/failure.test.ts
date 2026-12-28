import type { SDKAssistantMessageError } from '@anthropic-ai/claude-agent-sdk'
import { expect, test } from 'vitest'
import { ClaudeFailure } from '../failure.js'

// A flagged error of the result's own generation: the verified evidence.
const origin = { generation: 'generation-1', stamps: [] }
const verified = (error: SDKAssistantMessageError | null) =>
  error === null
    ? null
    : {
        error,
        apiErrorMessage: true,
        generation: origin.generation,
        stamps: []
      }
const classified = (
  failed: Parameters<typeof ClaudeFailure.result>[0],
  error: SDKAssistantMessageError | null
) => ClaudeFailure.result(failed, verified(error), origin)

const vendorSentence =
  "There's an issue with the selected model (claude-not-a-real-model-9). It may not exist or you may not have access to it."
const apiResult = {
  subtype: 'success' as const,
  is_error: true,
  terminal_reason: 'api_error' as const,
  api_error_status: 404,
  result: vendorSentence
}

test('captured unknown model is model unavailable with the typed API error', () => {
  expect(classified(apiResult, 'model_not_found')).toMatchObject({
    kind: 'model-unavailable',
    resetsAt: null,
    vendorCode: 404,
    message: vendorSentence
  })
})

test('authentication_failed is signed-out', () => {
  expect(
    classified({ ...apiResult, api_error_status: 401 }, 'authentication_failed')
  ).toMatchObject({
    kind: 'signed-out',
    resetsAt: null,
    vendorCode: 401,
    message: vendorSentence
  })
})

const messageOf = (result: string): string | null =>
  classified({ ...apiResult, result }, 'model_not_found').message

test('an empty vendor sentence gets a fallback and whitespace is preserved', () => {
  expect(messageOf('')).toBe('Claude could not finish the turn.')
  expect(messageOf(' \n')).toBe(' \n')
})

test('documented too-old error is actionable with original evidence', () => {
  const original = {
    code: 'claude_code_version_too_old',
    message: 'Update Claude'
  }
  expect(
    ClaudeFailure.thrown('other', 'Update Claude', original)
  ).toMatchObject({
    kind: 'version-too-old',
    message: 'Update Claude',
    raw: original
  })
})

test('documented nested too-old code takes precedence over HTTP status', () => {
  const original = {
    code: 400,
    error: { code: 'claude_code_version_too_old', message: 'Update Claude' }
  }
  expect(ClaudeFailure.toFailure(original)).toMatchObject({
    kind: 'version-too-old',
    raw: original
  })
})
