import { z } from 'zod'
import type { AccountEvidence } from '../index.js'
import { CodexFailure } from './failure.js'

const accountBodySchema = z.object({
  type: z.string(),
  planType: z.string().nullable().optional(),
  email: z.string().nullable().optional()
})

export const accountReadSchema = z.object({
  account: accountBodySchema.nullable().optional(),
  requiresOpenaiAuth: z.boolean()
})

export type AccountRead = z.infer<typeof accountReadSchema>

const textOrNull = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null || value.length === 0) return null
  return value
}

export type Method = 'chatgpt' | 'apiKey' | 'amazonBedrock' | 'gcp'
export const methods = {
  chatgpt: 'supported',
  apiKey: 'unsupported',
  amazonBedrock: 'unsupported',
  gcp: 'unsupported'
} as const satisfies Record<Method, 'supported' | 'unsupported'>
export const accountStatus = (
  body: AccountRead
): Extract<AccountEvidence<Method>, { kind: 'installed' }>['signIn'] => {
  const account = body.account
  if (account != null)
    return {
      kind: 'signed-in',
      method: Object.hasOwn(methods, account.type)
        ? (account.type as Method)
        : null,
      account: {
        plan: textOrNull(account.planType),
        email: textOrNull(account.email)
      }
    }
  if (body.requiresOpenaiAuth) return { kind: 'signed-out' }
  throw CodexFailure.thrown(
    'provider-unavailable',
    'Codex did not report a signed-in account.',
    body
  )
}
