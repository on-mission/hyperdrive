import type { Command, PromptMessage } from './contract.js'

type Prompt = Extract<Command, { type: 'prompt' | 'prompt-batch' }>

/**
 * A prompt as the harness's ordered items: the pending handoff first, as an
 * item of its own, then each message. A message with neither text nor images
 * adds nothing behind a handoff.
 */
export const promptItems = <Item>(
  command: Prompt,
  itemsOf: (message: Pick<PromptMessage, 'text' | 'images'>) => readonly Item[]
): Item[] => {
  const messages =
    command.type === 'prompt-batch'
      ? command.messages
      : command.context !== undefined &&
          command.text === '' &&
          !command.images?.length
        ? []
        : [command]
  return [
    ...(command.context === undefined
      ? []
      : itemsOf({ text: command.context })),
    ...messages.flatMap(itemsOf)
  ]
}
