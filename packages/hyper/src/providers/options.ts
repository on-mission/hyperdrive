import { z } from 'zod'
import { HyperFailure } from '../failure.js'
import { hostTargetSchema } from '../platform/index.js'
import type { AccountEvidence } from './index.js'

const notInstalledStatusSchema = z.object({
  status: z.literal('not-installed')
})
export const notSignedInStatusSchema = z.discriminatedUnion('reason', [
  z.object({
    status: z.literal('not-signed-in'),
    reason: z.literal('signed-out'),
    version: z.string().min(1).optional()
  }),
  z.object({
    status: z.literal('not-signed-in'),
    reason: z.literal('unsupported-sign-in'),
    method: z.string().min(1),
    version: z.string().min(1).optional()
  })
])
/**
 * The vendor's name for the signed-in account when it is not an email, such
 * as a username. Absent when the vendor reports none; a vendor that reports
 * an email fills `email` instead.
 */
const account = z.string().min(1).optional()

export const readyStatusSchema = z.object({
  status: z.literal('ready'),
  plan: z.string().min(1).nullable(),
  email: z.string().min(1).nullable(),
  account,
  version: z.string().min(1).optional()
})
export const versionIssueSchema = z.object({
  component: z.string().min(1),
  feature: z.string().min(1),
  requiredVersion: z.string().min(1),
  currentVersion: z.string().min(1).nullable()
})
export type VersionIssue = z.infer<typeof versionIssueSchema>

export const needsUpdateStatusSchema = readyStatusSchema.extend({
  status: z.literal('needs-update'),
  issues: z.tuple([versionIssueSchema], versionIssueSchema).readonly()
})
/** The provider does not run on this machine: its host and the hosts it runs on. */
export const unsupportedHostStatusSchema = z.object({
  status: z.literal('unsupported-host'),
  host: hostTargetSchema,
  supported: z.array(hostTargetSchema).min(1)
})
export const providerStatusSchema = z.union([
  unsupportedHostStatusSchema,
  notInstalledStatusSchema,
  notSignedInStatusSchema,
  readyStatusSchema,
  needsUpdateStatusSchema
])

/**
 * Whether a provider is installed and signed in.
 *
 * @useDeclaredType
 */
export type ProviderStatus = z.infer<typeof providerStatusSchema>

export const signedInStatusSchemas = [
  readyStatusSchema,
  needsUpdateStatusSchema
] as const
export const installedStatusSchemas = [
  ...signedInStatusSchemas,
  notSignedInStatusSchema
] as const

/** A status whose account is signed in. */
export type SignedInStatus = z.infer<(typeof signedInStatusSchemas)[number]>

/** A status whose provider is installed. */
export type InstalledStatus = z.infer<(typeof installedStatusSchemas)[number]>

export const ProviderStatus = {
  isSignedIn: (status: ProviderStatus): status is SignedInStatus =>
    status.status === 'ready' || status.status === 'needs-update',
  isInstalled: (status: ProviderStatus): status is InstalledStatus =>
    status.status === 'ready' ||
    status.status === 'needs-update' ||
    status.status === 'not-signed-in'
}

/** Whether the reported method is supported; an incomplete table is an error. */
export function supportsSignIn<M extends string>(
  provider: string,
  method: M | null,
  methods: Record<M, 'supported' | 'unsupported'>
): boolean {
  if (method === null) return true
  switch (methods[method]) {
    case 'supported':
      return true
    case 'unsupported':
      return false
    default:
      throw new HyperFailure(
        'provider-unavailable',
        `Provider ${provider} has no sign-in decision for ${method}.`,
        { provider }
      )
  }
}

/** Convert vendor evidence into the same consumer status for every provider. */
export function statusFromEvidence<M extends string>(
  evidence: AccountEvidence<M>,
  methods: Record<M, 'supported' | 'unsupported'>,
  provider: string
): ProviderStatus {
  switch (evidence.kind) {
    case 'missing':
      return { status: 'not-installed' }
    case 'installed': {
      const version =
        evidence.version === undefined ? {} : { version: evidence.version }
      switch (evidence.signIn.kind) {
        case 'signed-out':
          return { status: 'not-signed-in', reason: 'signed-out', ...version }
        case 'signed-in': {
          const { method, account } = evidence.signIn
          if (!supportsSignIn(provider, method, methods) && method !== null)
            return {
              status: 'not-signed-in',
              reason: 'unsupported-sign-in',
              method,
              ...version
            }
          const details = {
            plan: account.plan,
            email: account.email,
            ...(account.account === undefined
              ? {}
              : { account: account.account }),
            ...version
          }
          return evidence.issues === undefined
            ? { status: 'ready', ...details }
            : { status: 'needs-update', ...details, issues: evidence.issues }
        }
      }
    }
  }
}
