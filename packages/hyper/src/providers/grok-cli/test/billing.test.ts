import { expect, test, vi } from 'vitest'
import type * as Platform from '../../../platform/index.js'
import { modelsAuth } from '../account.js'
import { createGrokServices } from '../services.js'

type BillingReply = {
  kind: 'error'
  error: { code: number; message: string; data?: string }
}

const billing = vi.hoisted(() => {
  const reply: BillingReply = {
    kind: 'error',
    error: {
      code: -32601,
      message: 'Method not found',
      data: 'unknown ACP extension method: x.ai/billing'
    }
  }
  return { reply }
})

vi.mock('../../../platform/index.js', async importOriginal => {
  const original = await importOriginal<typeof Platform>()
  return {
    ...original,
    findExecutable: () => '/tmp/scratch/grok',
    runCommand: async (input: { argv: readonly string[] }) => ({
      status: 0,
      signal: null,
      timedOut: false,
      stdout:
        input.argv.at(-1) === '--version'
          ? 'grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]\n'
          : 'You are logged in with cursor.com.\n',
      stderr: ''
    }),
    stopProcess: async () => {}
  }
})

vi.mock('../probe.js', () => ({
  probeGrok: async () => ({
    initialize: { kind: 'result', result: {} },
    billing: billing.reply
  })
}))

const missingMethod: BillingReply = {
  kind: 'error',
  error: {
    code: -32601,
    message: 'Method not found',
    data: 'unknown ACP extension method: x.ai/billing'
  }
}

const authRequired: BillingReply = {
  kind: 'error',
  error: {
    code: -32000,
    message: 'Authentication required'
  }
}

test('models still classifies the exact signed-out line', () => {
  expect(modelsAuth('You are not authenticated.\n')).toEqual({
    kind: 'out',
    line: 'You are not authenticated.'
  })
})

test('models accepts the 1.x grok.com line and the 2.x cursor.com line', () => {
  expect(modelsAuth('You are logged in with grok.com.\n')).toEqual({
    kind: 'in',
    line: 'You are logged in with grok.com.'
  })
  expect(modelsAuth('You are logged in with cursor.com.\n')).toEqual({
    kind: 'in',
    line: 'You are logged in with cursor.com.'
  })
  expect(modelsAuth('You are logged in with example.com.\n').kind).toBe(
    'unknown'
  )
})

test('a missing billing method is a null plan, not a failure', async () => {
  billing.reply = missingMethod
  const provider = createGrokServices({
    clientName: 'billing missing',
    executable: '/tmp/scratch/grok'
  })
  try {
    const signal = new AbortController().signal
    const read = await provider.account.read(signal)
    expect(read).toMatchObject({
      kind: 'installed',
      version: '2.0.25',
      signIn: {
        kind: 'signed-in',
        account: { plan: null, email: null }
      }
    })
    const limits = provider.account.limits
    if (limits === null) throw new Error('Grok reports limits')
    await expect(limits(signal)).resolves.toEqual({ kind: 'not-reported' })
  } finally {
    await provider.stopEverything()
  }
})

test('authentication required is still not a signed-in plan', async () => {
  billing.reply = authRequired
  const provider = createGrokServices({
    clientName: 'billing auth',
    executable: '/tmp/scratch/grok'
  })
  try {
    const signal = new AbortController().signal
    const limits = provider.account.limits
    if (limits === null) throw new Error('Grok reports limits')
    await expect(limits(signal)).resolves.toEqual({ kind: 'signed-out' })
    await expect(provider.account.read(signal)).rejects.toMatchObject({
      message:
        'Grok says you are signed in, but it would not report your account. Try signing in to Grok again.'
    })
  } finally {
    await provider.stopEverything()
  }
})
