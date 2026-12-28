import { claude, claudeLaunch } from '../index.js'

/** Tests pass an explicit harness executable and environment in the fixture settings. */
export const fixtureProvider = () => {
  const provider = claude()
  return {
    ...provider,
    agent: { ...provider.agent, launchSpec: claudeLaunch }
  }
}
