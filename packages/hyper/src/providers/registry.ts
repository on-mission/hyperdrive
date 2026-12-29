/**
 * Everything exported from `@on-mission/hyperdrive/providers`.
 *
 * @module hyperdrive-providers
 */

import { antigravityProvider } from './antigravity/index.js'
import type { ModelMapping, ModelVariant } from './catalogue.js'
import { claudeProvider } from './claude/index.js'
import { codexProvider } from './codex/index.js'
import type { BuiltInProvider } from './contract.js'
import { cursorProvider } from './cursor/index.js'
import { grokProvider } from './grok-cli/index.js'
import type { ProviderOptions, ProviderSupport } from './index.js'
import type { ResolvedProviderSetup } from './setup.js'

export type { ProviderOptions } from './index.js'
export {
  checkForUpdate,
  readProviderLimits,
  readProviderStatus
} from './read-account.js'

/** A built-in provider and how to create it. */
export type ProviderEntry = {
  readonly id: string
  readonly displayName: string
  readonly company: string
  readonly support: ProviderSupport
  readonly setup: ResolvedProviderSetup
  readonly parseModelId: ModelMapping<ModelVariant>['parse'] | undefined
  readonly create: (options: ProviderOptions) => BuiltInProvider
}

/** The built-in providers. */
export const builtInProviders: readonly (ProviderEntry & {
  readonly versions: { readonly takeover: number; readonly body: number }
})[] = [
  codexProvider,
  claudeProvider,
  grokProvider,
  cursorProvider,
  antigravityProvider
]
