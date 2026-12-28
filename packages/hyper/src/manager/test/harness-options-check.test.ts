import { expect, test } from 'vitest'
import { claude } from '../../providers/claude/index.js'
import { codex } from '../../providers/codex/index.js'
import type { Provider } from '../../providers/contract.js'
import { checkHarnessOptions } from '../harness-options.js'

const check = (provider: Provider, entry: Record<string, unknown>) =>
  checkHarnessOptions({
    provider,
    options: { [provider.id]: entry } as never
  })

test('a whole value is accepted where a provider allows one', () => {
  const provider = claude({ clientName: 'test' }) as unknown as Provider
  expect(() =>
    check(provider, { settings: '/work/settings.json' })
  ).not.toThrow()
  // `extraArgs` holds protected paths and takes no whole value.
  expect(() => check(provider, { extraArgs: 'resume' })).toThrow(
    expect.objectContaining({ kind: 'invalid-request' })
  )
})

test('Codex refuses config keys it sends as explicit parameters', () => {
  const provider = codex({ clientName: 'test' }) as unknown as Provider
  for (const key of [
    'model',
    'approval_policy',
    'sandbox_mode',
    'service_tier',
    'developer_instructions'
  ])
    expect(() => check(provider, { [key]: 'x' })).toThrow(
      expect.objectContaining({ message: expect.stringContaining(key) })
    )
  expect(() =>
    check(provider, { sandbox_workspace_write: { network_access: true } })
  ).toThrow(
    expect.objectContaining({
      message: expect.stringContaining('sandbox_workspace_write')
    })
  )
  expect(() => check(provider, { review_model: 'x' })).not.toThrow()
})
