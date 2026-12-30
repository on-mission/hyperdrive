import type { Command, PromptMessage } from '../providers/contract.js'
import type { HostCommand, HostPromptMessage } from './commands.js'

const promptMessageOf = ({
  metadata: _metadata,
  kind,
  ...message
}: HostPromptMessage): PromptMessage =>
  kind === undefined ? message : { ...message, role: kind }

const inFront = (handoff: string, text: string): string =>
  [handoff, text].filter(part => part !== '').join('\n\n')

/**
 * A host command as the provider receives it: plain text, and the message's
 * role, which the store calls `kind`. `metadata` is the log's own and stays out. A pending handoff
 * goes beside the text as `context` for a driver that takes it as an item,
 * and in front of the text (a batch's first message) for one that does not,
 * so it is never dropped.
 */
export const providerCommandOf = (
  command: HostCommand,
  handoff?: string,
  /** The driver declared `handoffAsItem`. */
  asItem = false
): Command => {
  if (command.type === 'prompt-batch') {
    const [first, second, ...rest] = command.messages
    const joined = handoff !== undefined && !asItem
    return {
      type: 'prompt-batch',
      ...(handoff === undefined || joined ? {} : { context: handoff }),
      messages: [
        joined
          ? { ...promptMessageOf(first), text: inFront(handoff, first.text) }
          : promptMessageOf(first),
        promptMessageOf(second),
        ...rest.map(promptMessageOf)
      ]
    }
  }
  if (command.type === 'answer' || command.type === 'reply') {
    const { metadata: _metadata, ...rest } = command
    return rest
  }
  if (command.type === 'prompt' || command.type === 'steer') {
    const { metadata: _metadata, kind, ...message } = command
    const rest = kind === undefined ? message : { ...message, role: kind }
    if (handoff === undefined || rest.type !== 'prompt') return rest
    return asItem
      ? { ...rest, context: handoff }
      : { ...rest, text: inFront(handoff, rest.text) }
  }
  return command
}
