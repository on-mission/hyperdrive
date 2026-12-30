import { ToolSocket } from '../../tool-socket.js'
import { codex } from '../index.js'
import { codexLaunch } from '../launch.js'

/** Tests pass an explicit harness executable and environment in the fixture settings. */
export const fixtureProvider = () => {
  const provider = codex({ clientName: 'Hyper' })
  const launchSpec: typeof provider.agent.launchSpec = input =>
    ToolSocket.launch(codexLaunch(input), input)
  return {
    ...provider,
    agent: { ...provider.agent, launchSpec }
  }
}
