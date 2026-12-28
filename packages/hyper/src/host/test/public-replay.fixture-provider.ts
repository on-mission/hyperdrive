import { sourceKey } from '../../keeper/record.js'
import type { FoldOutput, Provider } from '../../providers/contract.js'
import { stdio } from '../../test/fake-keeper.js'
import type { fakeProvider } from '../../test/fake-provider.js'

export const publicReplayDisplay = (
  provider: ReturnType<typeof fakeProvider>,
  showUsage: boolean
): Provider => {
  const encode = provider.agent.driver.encode
  provider.agent.driver.encode = (state, command, id) =>
    command.type === 'steer'
      ? {
          refused: {
            code: 'unsupported',
            message: 'The stand-in cannot steer.'
          }
        }
      : command.type === 'prompt'
        ? [
            {
              connection: stdio,
              bytes: Buffer.from(
                JSON.stringify({ id, text: command.text }) + '\n'
              )
            }
          ]
        : encode(state, command, id)
  const apply = provider.agent.fold.apply
  provider.agent.fold.apply = (state, entry, context) => {
    const folded = apply(state, entry, context)
    return {
      ...folded,
      out: folded.out.flatMap<FoldOutput<null>>(output => {
        if (
          (output.type === 'event' || output.type === 'final') &&
          output.event.type === 'text'
        )
          return [
            {
              ...output,
              event: {
                ...output.event,
                type: 'text.completed',
                itemId: output.key
              }
            }
          ]
        if (output.type !== 'turn-started' && output.type !== 'turn-ended')
          return [output]
        const type =
          output.type === 'turn-started' ? 'turn.started' : 'turn.completed'
        const key = (kind: string) =>
          sourceKey({
            anchor: context.anchorAt(context.startByte),
            kind,
            vendorId: output.turnId
          })
        return [
          output,
          {
            type: 'event',
            key: key(type),
            event: {
              type,
              turnId: output.turnId,
              ...(type === 'turn.completed' ? { outcome: 'completed' } : {})
            }
          },
          ...(type === 'turn.started' && output.turnId === 'first'
            ? [
                {
                  type: 'event' as const,
                  key: key('compaction.started'),
                  event: {
                    type: 'compaction.started',
                    attemptId: 'before-restart',
                    turnId: output.turnId
                  }
                }
              ]
            : []),
          ...(showUsage && type === 'turn.started'
            ? [
                {
                  type: 'event' as const,
                  key: key('usage'),
                  event: {
                    type: 'usage',
                    turnId: output.turnId,
                    model: 'fake-model',
                    tokens: {
                      input: 1,
                      cachedRead: null,
                      cacheCreation: null,
                      output: 1,
                      reasoning: null,
                      total: 2
                    },
                    cost: null,
                    context: { used: null, limit: null }
                  }
                }
              ]
            : [])
        ]
      })
    }
  }
  return provider
}
