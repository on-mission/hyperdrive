import type { ProviderSessionInput } from '../index.js'
import { ClaudeToolName } from './events.js'

/** The app's choices about Claude's own helper and question tools. */
export const ClaudeVendorTools = {
  forSession: ({
    helpers,
    questions
  }: ProviderSessionInput['vendorTools']) => ({
    disallowedTools: [
      ...(helpers === 'off'
        ? [ClaudeToolName.helper, ClaudeToolName.workflow]
        : []),
      ...(questions === 'off' ? [ClaudeToolName.question] : [])
    ]
  })
}
