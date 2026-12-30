import { claude } from '../index.js'
import { claudeLaunch } from '../launch.js'

/** Tests pass an explicit harness executable and environment in the fixture settings. */
export const fixtureProvider = () => {
  const provider = claude({ clientName: 'Hyper' })
  return {
    ...provider,
    agent: { ...provider.agent, launchSpec: claudeLaunch }
  }
}
