import { currentHost, hostIn } from '../platform/index.js'
import type { ProviderSetup } from './contract.js'
import type { ProviderAccount, ProviderUpdate } from './index.js'
import { type ProviderStatus, statusFromEvidence } from './options.js'

/**
 * Read provider evidence and translate it to the common status. A provider
 * that does not run on this host reports so without being asked anything.
 */
export const readProviderStatus = async <Method extends string>(
  provider: {
    id: string
    account: ProviderAccount<Method>
    setup?: ProviderSetup
  },
  signal: AbortSignal
): Promise<ProviderStatus> => {
  const host = currentHost()
  if (provider.setup !== undefined && host !== null) {
    const { hosts } = (await provider.setup.read(signal)).install
    if (!hostIn(hosts, host))
      return { status: 'unsupported-host', host, supported: [...hosts] }
  }
  return statusFromEvidence(
    await provider.account.read(signal),
    provider.account.methods,
    provider.id
  )
}

/** Check without installing; null means that the provider cannot report. */
export const checkForUpdate = async <Method extends string>(
  provider: {
    account: ProviderAccount<Method>
  },
  signal: AbortSignal
): Promise<ProviderUpdate | null> => {
  const result = await provider.account.checkForUpdate(signal)
  if (result.kind === 'not-reported') return null
  const { kind: _, ...update } = result
  return update
}
