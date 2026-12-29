import type { JsonValue, SessionId } from '../../events/values.js'
import { describeFailure } from '../../failure.js'
import { settingsSchema } from '../../providers/catalogue.js'
import {
  type HistoryRecord,
  savedHistoryRecordSchema
} from '../../usage/history.js'
import { appendDeletedBindings } from '../deleted-sessions.js'
import { failure } from '../failed.js'
import {
  DurableSessionStore,
  type ScratchDeleteResult
} from '../session-store.js'
import type { ChangeContext } from './context.js'
import type { TakeAway } from './take-away.js'

/** Stop and delete a scratch conversation after verifying its ownership. */
export const createScratch = (
  context: Pick<
    ChangeContext,
    | 'directory'
    | 'files'
    | 'gates'
    | 'lifecycle'
    | 'nodeBinary'
    | 'providerFor'
    | 'roster'
  >,
  takeAway: TakeAway
) => {
  const { files, gates, lifecycle, roster, providerFor } = context
  async function deleteScratch(input: {
    scratchId: SessionId
    operationId: string
  }): Promise<ScratchDeleteResult> {
    const { scratchId, operationId } = input
    const refused = (code: string, message: string) => ({
      refused: failure(code, message).failure
    })
    if (lifecycle.phase() !== 'live' || gates.isChanging(scratchId))
      return refused('session-busy', 'The scratch conversation is busy.')
    gates.startChange(scratchId)
    try {
      const index = DurableSessionStore.open<JsonValue>(files.root(scratchId))
      try {
        const owned = index.scratchOwnership()
        if (owned === undefined || owned.operationId !== operationId)
          return refused(
            'invalid-request',
            'This operation did not create that scratch conversation.'
          )
        if (owned.deletion !== undefined) return owned.deletion
        const provider = providerFor(index.definition.providerId)
        if (provider?.deleteScratch === undefined) {
          const result = { status: 'skipped' } as const
          index.saveScratchDeletion(owned, result)
          return result
        }
        // From the saved session: its agent may be running, busy or gone.
        // It is stopped before the harness's copy is deleted.
        const target = index.state().resume?.vendorSessionId
        if (
          index.definition.incarnation !== owned.incarnation ||
          target === undefined ||
          target === owned.sourceVendorSessionId
        )
          return refused(
            'invalid-request',
            'The original scratch conversation could not be verified.'
          )
        const { settings } = index.definition
        const selection = settingsSchema.parse(settings['settings'] ?? {})
        const preserveUsage = async (records: readonly HistoryRecord[]) => {
          if (records.length === 0) return
          const usage = savedHistoryRecordSchema.array().parse(records)
          if (usage.some(record => record.vendorSessionId !== target))
            throw new Error(
              'The scratch usage belongs to another conversation.'
            )
          await appendDeletedBindings(context.directory, [
            {
              provider: provider.id,
              vendorIds: [target],
              settings: selection,
              usage
            }
          ])
        }
        index.saveScratchDeletion(owned, { status: 'unknown' })
        try {
          await takeAway(files.active(scratchId), scratchId)
          const status = await provider.deleteScratch({
            vendorSessionId: target,
            settings,
            nodeBinary: context.nodeBinary,
            preserveUsage
          })
          const result = { status } as const
          index.saveScratchDeletion(owned, result)
          return result
        } catch (error) {
          const result = refused(
            'scratch-delete-failed',
            describeFailure(error).message
          )
          index.saveScratchDeletion(owned, result)
          return result
        }
      } finally {
        index.close()
      }
    } finally {
      gates.endChange(scratchId)
      roster.get(scratchId)?.commands.notify()
    }
  }

  return deleteScratch
}
