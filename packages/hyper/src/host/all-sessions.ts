import type { Dirent } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { SessionId } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type { AgentRunner, LiveAgent } from './agent/live.js'
import type { KeeperProcesses } from './agent/process.js'
import type { Attach, AttachFailure, AttachOne } from './change/attach.js'
import type { TakeAway } from './change/take-away.js'
import type { SessionFiles } from './files/session-files.js'
import type { Gates } from './gates.js'
import type { Lifecycle } from './lifecycle.js'
import type { Roster } from './roster.js'
import type { RestartPlan } from './session-store.js'
import { beginStartup, beginStartupAttach } from './startup-phases.js'
import {
  migrateStores,
  type StoreMigrationProgress,
  storeOpenFailure
} from './store-migrations/stores.js'

export type AttachResult = {
  attached: readonly SessionId[]
  failed: readonly ({ sessionId: SessionId } & AttachFailure)[]
  restarting: readonly { sessionId: SessionId; step: RestartPlan['step'] }[]
  /** Temporary sessions to delete. No agent was attached for them. */
  scratches: readonly { sessionId: SessionId; operationId: string }[]
  lockHeldBy?: { pid: number | null }
}
/** Puts nested errors in the message: a printed AggregateError can omit them. */
const messagesOf = (errors: readonly unknown[]): string =>
  errors.map(String).join('; ')

/** Attach, stop and release the agents across all sessions. */
export const createAllSessions = ({
  sessionsRoot,
  files,
  roster,
  gates,
  lifecycle,
  processes,
  attach,
  takeAway,
  gone
}: {
  sessionsRoot: string
  files: SessionFiles
  roster: Roster<LiveAgent>
  gates: Gates
  lifecycle: Lifecycle
  processes: KeeperProcesses
  attach: Attach
  takeAway: TakeAway
  gone: AgentRunner['gone']
}) => {
  const { attachOne } = attach
  const startup = new AbortController()
  async function stopAll(): Promise<void> {
    return lifecycle.whileCancelled(
      new HyperFailure(
        'hyper-unavailable',
        'The session manager is stopping its agents.'
      ),
      async () => {
        startup.abort()
        await processes.launchesSettled()
        await attach.settled()
        const folders = await readdir(sessionsRoot, { withFileTypes: true })
        const outcomes = await Promise.allSettled(
          folders
            .filter(folder => folder.isDirectory())
            .map(async folder => {
              const sessionId = folder.name as SessionId
              const activePath = roster.get(sessionId)?.store.directory
              const candidatePath = roster.get(sessionId, 'candidate')?.store
                .directory
              const all = await files.folders(folder.name)
              const stopped = await Promise.allSettled(
                all.map(item =>
                  takeAway(
                    item,
                    sessionId,
                    item === activePath
                      ? 'active'
                      : item === candidatePath
                        ? 'candidate'
                        : null
                  )
                )
              )
              const errors = stopped.flatMap(result =>
                result.status === 'rejected' ? [result.reason] : []
              )
              if (errors.length > 0)
                throw new AggregateError(
                  errors,
                  `Could not stop session ${sessionId}: ${messagesOf(errors)}`
                )

              let saved: ReturnType<SessionFiles['openActive']> | undefined
              try {
                saved = files.openActive(sessionId)
                saved.store.state()
                saved.store.historySummary()
              } catch {
                saved?.close()
                return
              }
              try {
                await gone(saved.store)
              } finally {
                saved.close()
              }
            })
        )
        const errors = outcomes.flatMap(result =>
          result.status === 'rejected' ? [result.reason] : []
        )
        if (errors.length > 0)
          throw new AggregateError(
            errors,
            `Could not stop every Keeper. ${messagesOf(errors)}`
          )
      }
    )
  }

  async function attachAll(input: {
    lockTimeoutMs: number
    onAcquired?: (sessionId: SessionId, completion: Promise<AttachOne>) => void
    onStoreMigration?: (progress: StoreMigrationProgress) => void
  }): Promise<AttachResult> {
    const result = await lifecycle.open(input.lockTimeoutMs, async signal => {
      files.allowHistoryReaders()
      await mkdir(sessionsRoot, { recursive: true, mode: 0o700 })
      // Holding the host lock and before any agent attaches: older stores are
      // brought up to date. One that fails keeps its version and its session
      // is reported failed; the others attach.
      const migration = await migrateStores(
        dirname(sessionsRoot),
        input.onStoreMigration,
        signal
      )
      files.rememberHistoryRepairs(migration.pendingRepairs)
      const unmigrated = new Map<SessionId, unknown>()
      for (const { path, error } of migration.failed) {
        const sessionId = relative(sessionsRoot, path).split(sep)[0]
        if (sessionId !== undefined && !unmigrated.has(sessionId as SessionId))
          unmigrated.set(sessionId as SessionId, error)
      }
      const endEntries = beginStartup('store-enumeration')
      let entries: Dirent<string>[]
      try {
        entries = await readdir(sessionsRoot, { withFileTypes: true })
      } finally {
        endEntries?.()
      }
      const endAttach = beginStartupAttach()
      const outcomes = await Promise.all(
        entries
          .filter(entry => entry.isDirectory())
          .map(async entry => {
            gates.hold(entry.name as SessionId)
            const sessionId = entry.name as SessionId
            if (unmigrated.has(sessionId))
              return {
                sessionId,
                result: {
                  state: 'failed' as const,
                  detail: storeOpenFailure(unmigrated.get(sessionId))
                }
              }
            const endStat = beginStartup('store-enumeration', sessionId)
            try {
              await stat(join(sessionsRoot, entry.name, 'session.sqlite'))
            } catch (error) {
              return {
                sessionId,
                result:
                  error instanceof Error &&
                  'code' in error &&
                  error.code === 'ENOENT'
                    ? { state: 'skipped' as const }
                    : {
                        state: 'failed' as const,
                        detail: storeOpenFailure(error)
                      }
              }
            } finally {
              endStat?.()
            }
            const onAcquired = input.onAcquired
            if (onAcquired === undefined)
              return { sessionId, result: await attachOne(sessionId, signal) }

            const acquired = Promise.withResolvers<{ state: 'catching-up' }>()
            const completion = attachOne(
              sessionId,
              AbortSignal.any([signal, startup.signal]),
              () => {
                gates.startRecovery(sessionId)
                acquired.resolve({ state: 'catching-up' })
              }
            )
            const result = await Promise.race([completion, acquired.promise])
            if (result.state === 'catching-up')
              onAcquired(sessionId, completion)
            return { sessionId, result }
          })
      )
      endAttach?.()
      return {
        attached: outcomes.flatMap(({ sessionId, result }) =>
          result.state === 'attached' ? [sessionId] : []
        ),
        failed: outcomes.flatMap(({ sessionId, result }) =>
          result.state === 'failed' ? [{ sessionId, ...result.detail }] : []
        ),
        restarting: outcomes.flatMap(({ sessionId, result }) =>
          result.state === 'restarting'
            ? [{ sessionId, step: result.step }]
            : []
        ),
        scratches: outcomes.flatMap(({ sessionId, result }) =>
          result.state === 'scratch'
            ? [{ sessionId, operationId: result.operationId }]
            : []
        )
      }
    })
    return 'heldBy' in result
      ? {
          attached: [],
          failed: [],
          restarting: [],
          scratches: [],
          lockHeldBy: result.heldBy
        }
      : result
  }

  async function retry(input: { sessionId: SessionId }): Promise<AttachResult> {
    if (!lifecycle.ownsFolder() || !lifecycle.acceptsCommands())
      throw new Error('Keeper host is not attaching or attached.')
    const { sessionId } = input
    const result = await attachOne(sessionId, lifecycle.attachSignal())
    return {
      attached: result.state === 'attached' ? [sessionId] : [],
      failed:
        result.state === 'failed' ? [{ sessionId, ...result.detail }] : [],
      restarting:
        result.state === 'restarting' ? [{ sessionId, step: result.step }] : [],
      scratches: []
    }
  }

  async function release(beforeClose?: () => Promise<void>): Promise<void> {
    const running = new Set<LiveAgent>()
    const abortRegistered = () => {
      for (const live of roster.all()) {
        if (running.has(live)) continue
        running.add(live)
        live.tools.forget()
        live.controller.abort()
      }
    }
    return lifecycle.release({
      end: async () => {
        await attach.settled()
        // Existing pumps may be holding up tracked operations. Abort those
        // first, then pick up any agents registered while that work settled.
        abortRegistered()
        await lifecycle.settled()
        abortRegistered()
        const results = await Promise.allSettled(
          Array.from(running, live => live.result)
        )
        await beforeClose?.()
        const errors = results.flatMap(result =>
          result.status === 'rejected' ? [result.reason] : []
        )
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1)
          throw new AggregateError(
            errors,
            'Multiple agent pumps failed during release.'
          )
      },
      close: () => {
        // Release suspended readers before the folder lease becomes available
        // to a successor. Their callbacks can be waiting on this release.
        files.releaseHistoryReaders()
        for (const live of running) live.dispose()
        roster.clear()
      }
    })
  }

  return { attachAll, retry, stopAll, release }
}
