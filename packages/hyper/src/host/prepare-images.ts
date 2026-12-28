import { readFile } from 'node:fs/promises'
import type { Failure } from '../events/values.js'
import type { ProviderSupport } from '../providers/index.js'
import type { HostCommand, HostPromptMessage } from './commands.js'

type Message = Extract<HostCommand, { type: 'prompt' | 'steer' }>
type MessageWithImages = Message & Required<Pick<Message, 'images'>>

export const hasImages = (command: HostCommand): command is MessageWithImages =>
  (command.type === 'prompt' || command.type === 'steer') &&
  command.images !== undefined &&
  command.images.length > 0

/** Prepare paths only when the provider needs their bytes. */
const prepareMessage = async <Input extends Message | HostPromptMessage>(
  command: Input,
  support: ProviderSupport['images']
): Promise<Input | { refused: Failure }> => {
  if (!command.images?.length) return command
  if (support === undefined)
    return {
      refused: {
        code: 'images-unsupported',
        message: 'This provider does not support images.'
      }
    }
  if (support.paths) return command
  try {
    return {
      ...command,
      images: await Promise.all(
        command.images.map(async image =>
          image.path === undefined
            ? image
            : {
                ...image,
                data: (await readFile(image.path)).toString('base64')
              }
        )
      )
    }
  } catch (error) {
    return {
      refused: {
        code: 'image-read-failed',
        message: error instanceof Error ? error.message : String(error)
      }
    }
  }
}

export const prepareImages = async (
  command: MessageWithImages | Extract<HostCommand, { type: 'prompt-batch' }>,
  support: ProviderSupport['images']
): Promise<HostCommand | { refused: Failure }> => {
  if (command.type !== 'prompt-batch') return prepareMessage(command, support)
  const [first, second, ...rest] = command.messages
  const [head, next, tail] = await Promise.all([
    prepareMessage(first, support),
    prepareMessage(second, support),
    Promise.all(rest.map(message => prepareMessage(message, support)))
  ])
  if ('refused' in head) return head
  if ('refused' in next) return next
  const later: HostPromptMessage[] = []
  for (const message of tail) {
    if ('refused' in message) return message
    later.push(message)
  }
  return { ...command, messages: [head, next, ...later] }
}
