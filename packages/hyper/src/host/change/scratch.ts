import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { JsonValue, SessionId } from '../../events/values.js'
import { describeFailure } from '../../failure.js'
import { settingsSchema } from '../../providers/catalogue.js'
import {
  type HistoryRecord,
  savedHistoryRecordSchema
} from '../../usage/history.js'
import { endedOrWait } from '../agent/ended-or-wait.js'
import { appendDeletedBindings } from '../deleted-sessions.js'
import { failure } from '../failed.js'
import {
  DurableSessionStore,
  type ScratchDeleteResult
} from '../session-store.js'
import type { Attach } from './attach.js'
import type { ChangeContext } from './context.js'
import { sourceForkOperation } from './fork-source.js'
import type { TakeAway } from './take-away.js'

/**
 * What became of the harness's copy. `none`: it never made one.
 * `unidentified`: it may have made one, and nothing says which. `refused`:
 * it is still there, and deleting it can be tried again.
 */
export type ScratchDeletion =
  | ScratchDeleteResult
  | { status: 'none' | 'unidentified' }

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
  attach: Attach,
  takeAway: TakeAway
) => {
  const { files, gates, lifecycle, roster, providerFor } = context
  const savedId = (id: SessionId) =>
    files.withActive(id, store => store.state().resume?.vendorSessionId)
  const saved = (id: SessionId) =>
    existsSync(join(files.root(id), 'session.sqlite'))

  /**
   * The id its own agent reported, read from the Keeper if that still runs. A
   * fork under way is waited for; an agent with a new conversation may have
   * nothing to say before its first message.
   */
  const reportedByAgent = async (
    scratchId: SessionId,
    forking: boolean
  ): Promise<{ id: string } | ScratchDeletion> => {
    const directory = files.active(scratchId)
    if (!existsSync(join(directory, 'keeper.json'))) return { status: 'none' }
    const running = () =>
      roster.get(scratchId) ?? roster.get(scratchId, 'candidate')
    const reported = () => savedId(scratchId)
    if (running() === undefined) {
      const failed = await attach.open(
        directory,
        DurableSessionStore.open<JsonValue>(directory),
        lifecycle.hostSignal()
      )
      const id = reported()
      if (id !== undefined) return { id }
      // Its Keeper is there and could not be read, so it can be tried again.
      if (failed !== null && failed.failure.code !== 'keeper-exited')
        return { refused: failed.failure }
    }
    for (;;) {
      const live = running()
      const observed = live?.progress ?? 0
      const id = reported()
      if (id !== undefined) return { id }
      if (live === undefined) return { status: 'unidentified' }
      if (!forking) return { status: 'none' }
      lifecycle.hostSignal().throwIfAborted()
      await endedOrWait(live, observed, lifecycle.hostSignal())
      // An agent that ended stays listed until it is taken away.
      if (!live.ready) {
        const last = reported()
        return last === undefined ? { status: 'unidentified' } : { id: last }
      }
    }
  }

  /** The harness's copy, by its own id, or why there is none to name. */
  const findCopy = async (
    index: DurableSessionStore<JsonValue>
  ): Promise<{ id: string } | ScratchDeletion> => {
    const scratchId = index.definition.sessionId
    const state = index.state()
    if (state.resume !== undefined) return { id: state.resume.vendorSessionId }
    const input = index.creationInput()
    const source = input?.scratch?.sourceSessionId
    if (input?.start === undefined || state.forkBase !== undefined) {
      return reportedByAgent(scratchId, state.forkBase !== undefined)
    }
    // The source's agent was asked to fork: its store has the answer.
    if (source === undefined || !saved(source))
      return { status: 'unidentified' }
    const forkId = `fork/${sourceForkOperation(scratchId)}`
    const savedFork = () =>
      files
        .withEach(source, store => {
          const fork = store.fork(forkId)
          return fork === undefined ? [] : [fork.result]
        })
        .at(-1)
    let outcome = savedFork()
    if (
      outcome !== undefined &&
      'unknown' in outcome &&
      roster.get(source)?.ready !== true
    ) {
      // Startup can register the source before its Keeper replays the fork
      // reply. Join that attach or connect to the old agent, starting none.
      const attached = await attach.attachOne(source, lifecycle.hostSignal())
      if (attached.state === 'failed')
        return { refused: attached.detail.failure }
      outcome = savedFork()
    }
    const live = roster.get(source)
    if (outcome !== undefined && 'unknown' in outcome && live?.ready === true) {
      // Asked before a crash: its agent may still answer.
      const answered = Promise.withResolvers<unknown>()
      live.forkReplies.set(forkId, answered.resolve)
      try {
        await lifecycle.duringWork(() =>
          Promise.race([answered.promise, live.result])
        )
      } finally {
        live.forkReplies.delete(forkId)
      }
      outcome = savedFork()
    }
    if (outcome === undefined || 'refused' in outcome) return { status: 'none' }
    return 'resume' in outcome
      ? { id: outcome.resume.vendorSessionId }
      : { status: 'unidentified' }
  }

  async function deleteScratch(input: {
    scratchId: SessionId
    operationId: string
  }): Promise<ScratchDeletion> {
    const { scratchId, operationId } = input
    const refused = (code: string, message: string) => ({
      refused: failure(code, message).failure
    })
    if (lifecycle.phase() !== 'live')
      return refused('hyper-unavailable', 'Hyper is closing.')
    if (gates.isChanging(scratchId))
      return refused('session-busy', 'The scratch conversation is busy.')
    if (!saved(scratchId)) return { status: 'none' }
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
        const { deletion } = owned
        if (
          deletion !== undefined &&
          'status' in deletion &&
          deletion.status !== 'unknown'
        )
          return deletion
        const stop = () =>
          takeAway(
            files.active(scratchId),
            scratchId,
            roster.get(scratchId, 'candidate') === undefined
              ? 'active'
              : 'candidate'
          )
        const provider = providerFor(index.definition.providerId)
        if (provider !== undefined && provider.deleteScratch === undefined) {
          const result = { status: 'skipped' } as const
          index.saveScratchDeletion(owned, result)
          return result
        }
        const found = await findCopy(index)
        await stop()
        // What the agent said last is saved while it stops.
        const last = 'id' in found ? undefined : savedId(scratchId)
        const copy = last === undefined ? found : { id: last }
        if (!('id' in copy)) return copy
        if (provider?.deleteScratch === undefined)
          return refused(
            'provider-not-registered',
            'No provider is registered with that id.'
          )
        const target = copy.id
        if (
          index.definition.incarnation !== owned.incarnation ||
          target === owned.sourceVendorSessionId
        )
          return { status: 'unidentified' }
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
