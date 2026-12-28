import type { ProviderAccount } from '../providers/index.js'
import { statusFromEvidence } from '../providers/options.js'

export const statusOf = async (
  account: ProviderAccount<string>,
  id = 'test',
  signal: AbortSignal = new AbortController().signal
) => statusFromEvidence(await account.read(signal), account.methods, id)
