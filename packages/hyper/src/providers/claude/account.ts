import { tryit } from 'radash'
import { z } from 'zod'
import type { AccountEvidence } from '../index.js'
import { supportsSignIn } from '../options.js'
import { ClaudeFailure } from './failure.js'
import { claudeProviderId } from './provider-id.js'

const accountSchema = z.object({
  email: z.string().nullish(),
  subscriptionType: z.string().nullish()
})

const authStatusSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().nullish()
})

/** Claude initialize account reply. */
export const initAccountSchema = z.object({
  account: accountSchema.nullish()
})

export type AuthStatus = z.infer<typeof authStatusSchema>
type Account = z.infer<typeof accountSchema>

const textOrNull = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null || value.length === 0) return null
  return value
}

export type Method = 'claude.ai' | 'api_key' | 'api_key_helper' | 'third_party'
export const methods = {
  'claude.ai': 'supported',
  api_key: 'unsupported',
  api_key_helper: 'unsupported',
  third_party: 'unsupported'
} as const satisfies Record<Method, 'supported' | 'unsupported'>
export const methodOf = (auth: AuthStatus): Method | null =>
  auth.authMethod != null && Object.hasOwn(methods, auth.authMethod)
    ? (auth.authMethod as Method)
    : null
export const isSubscriptionSignIn = (auth: AuthStatus): boolean =>
  auth.loggedIn && supportsSignIn(claudeProviderId, methodOf(auth), methods)

export const parseAuthStatus = (stdout: string): AuthStatus | null => {
  const start = stdout.indexOf('{')
  const end = stdout.lastIndexOf('}')
  if (start < 0 || end < start) return null
  const [error, value] = tryit(
    () => JSON.parse(stdout.slice(start, end + 1)) as unknown
  )()
  if (error !== undefined) return null
  const parsed = authStatusSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export const accountStatus = (
  account: Account | null | undefined
): Extract<AccountEvidence<Method>, { kind: 'installed' }>['signIn'] & {
  kind: 'signed-in'
} => {
  if (account == null) {
    throw ClaudeFailure.thrown(
      'provider-unavailable',
      'Claude did not report a signed-in account.',
      account
    )
  }
  return {
    kind: 'signed-in',
    method: null,
    account: {
      plan: textOrNull(account.subscriptionType),
      email: textOrNull(account.email)
    }
  }
}

const acceptedSignInHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase()
  return (
    host === 'claude.ai' ||
    host.endsWith('.claude.ai') ||
    host === 'claude.com' ||
    host.endsWith('.claude.com') ||
    host === 'anthropic.com' ||
    host.endsWith('.anthropic.com')
  )
}

/** Which URL in Claude's sign-in output may be shown as a sign-in link. */
export const SignInUrl = {
  /**
   * The first accepted sign-in URL in `text`, or null. Until `ended`, a URL
   * that runs to the end of `text` may still be arriving, so it waits.
   */
  read: (text: string, ended: boolean): string | null => {
    // A link ends at a control character too: a terminal hyperlink
    // (OSC 8) prints the link, BEL, the link again and ESC.
    for (const match of text.matchAll(/https:\/\/[^\s<>"'\p{Cc}]+/gu)) {
      const start = match.index ?? 0
      const consumed = start + match[0].length
      if (!ended && consumed === text.length) return null
      const raw = match[0].replace(/[).,]+$/u, '')
      if (raw.length === 0) continue
      const [urlError, parsed] = tryit(() => new URL(raw))()
      if (urlError !== undefined || parsed === undefined) continue
      if (parsed.username !== '' || parsed.password !== '') continue
      if (!acceptedSignInHost(parsed.hostname)) continue
      return raw
    }
    return null
  }
}
