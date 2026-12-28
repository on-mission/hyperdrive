import type { AccountEvidence, ProviderAccount } from '../index.js'
import type { ProviderStatus } from '../options.js'

type Method = 'subscription' | 'api-key'
const signedOut: AccountEvidence<Method> = {
  kind: 'installed',
  // @ts-expect-error A signed-out account cannot carry a plan.
  signIn: { kind: 'signed-out', account: { plan: 'pro', email: null } }
}
// @ts-expect-error Every named method needs a decision.
const missingDecision: ProviderAccount<Method>['methods'] = {
  subscription: 'supported'
}
// @ts-expect-error An unsupported method needs its vendor name.
const missingMethod: ProviderStatus = {
  status: 'not-signed-in',
  reason: 'unsupported-sign-in'
}
const incomplete: Omit<ProviderAccount<Method>, 'checkForUpdate'> = {
  methods: { subscription: 'supported', 'api-key': 'unsupported' },
  read: async () => signedOut,
  signIn: null,
  limits: null
}
// @ts-expect-error A provider must state whether it can check for updates.
const missingUpdate: ProviderAccount<Method> = incomplete
// @ts-expect-error Provider read returns evidence, not consumer status.
const wrongRead: ProviderAccount<Method>['read'] = async () => ({
  status: 'not-installed'
})
void [missingDecision, missingMethod, missingUpdate, wrongRead]

// @ts-expect-error A provider author must name the known methods.
type MissingMethodParameter = ProviderAccount

import type { StrictProvider } from '../contract.js'

type StrictSignIn = Extract<
  Extract<
    Awaited<ReturnType<StrictProvider<Method>['account']['read']>>,
    { kind: 'installed' }
  >['signIn'],
  { kind: 'signed-in' }
>
// @ts-expect-error A provider cannot report a method outside its declared union.
const unchosenMethod: StrictSignIn['method'] = 'unlisted'
void unchosenMethod

import type { Provider } from '../contract.js'

declare const authoredProvider: StrictProvider<Method>
const consumerProvider: Provider = authoredProvider
void consumerProvider
