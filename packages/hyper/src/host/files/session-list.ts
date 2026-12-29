import type { SessionId } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { RequestId } from '../../keeper/record.js'
import type { OpenRequest } from '../../providers/contract.js'
import { requestTurn } from '../commands.js'
import { isSessionId, type SessionFiles } from './session-files.js'
import { savedListSnapshot } from './session-snapshot.js'
import {
  type DeferredViewFact,
  type DeferredViewFacts,
  observeSessionViews,
  type StoreViewUpdate
} from './session-view-updates.js'

type Seed = ReturnType<typeof savedListSnapshot>
type Summary = ReturnType<typeof factsFrom>['summary']
type QueueFacts = { stopped: boolean; parked: boolean; queued: boolean }
type Entry = Pick<
  Seed,
  'base' | 'definition' | 'deferred' | 'resume' | 'activeTurnId'
> & {
  summary: Summary
  since: number | undefined
  queue: QueueFacts
  deferredDirty: boolean
  deferredMessages: number
  deferredReplies: Map<RequestId, number>
}

const factsFrom = (summary: Seed['summary']) => {
  const queue = summary.observedQueue?.queue
  return {
    summary: {
      openApprovals: summary.openApprovals,
      goal: summary.goal,
      selectionIssue: summary.selectionIssue,
      settings: summary.settings,
      start: summary.start,
      forkedFrom: summary.forkedFrom
    },
    since: summary.projection?.since,
    queue: {
      stopped: queue?.stopped === true,
      parked: queue?.parked === true,
      queued: (queue?.queued.length ?? 0) > 0
    }
  }
}

const unreadable = (sessionId: SessionId, cause: unknown) =>
  new HyperFailure('other', 'The session log could not be read.', {
    cause,
    sessionId
  })

const countDeferred = (entry: Entry, fact: DeferredViewFact, by: 1 | -1) => {
  if (fact === true) entry.deferredMessages += by
  else {
    const count = (entry.deferredReplies.get(fact) ?? 0) + by
    if (count === 0) entry.deferredReplies.delete(fact)
    else entry.deferredReplies.set(fact, count)
  }
}

const replaceDeferred = (entry: Entry, facts: DeferredViewFacts) => {
  entry.deferred = facts
  entry.deferredDirty = false
  entry.deferredMessages = 0
  entry.deferredReplies.clear()
  for (const fact of facts.items.values()) countDeferred(entry, fact, 1)
}

const patch = (
  entry: Entry,
  change: StoreViewUpdate,
  scheduleDeferred: () => void
): void => {
  if (change.definition !== undefined) entry.definition = change.definition
  if (change.state !== undefined) {
    entry.resume = change.state.resume
    entry.activeTurnId = change.state.activeTurnId
  }
  if (change.summary !== undefined)
    Object.assign(entry, factsFrom(change.summary))
  if (entry.deferredDirty) {
    if (change.deferred !== undefined) scheduleDeferred()
    return
  }
  const barrier = entry.deferred.barrier
  if (barrier !== undefined && change.deferred?.get(barrier) === null) {
    entry.deferredDirty = true
    scheduleDeferred()
    return
  }
  for (const [id, fact] of change.deferred ?? []) {
    const previous = entry.deferred.items.get(id)
    if (previous !== undefined) countDeferred(entry, previous, -1)
    if (fact === null) entry.deferred.items.delete(id)
    else if (entry.deferred.barrier === undefined) {
      entry.deferred.items.set(id, fact)
      countDeferred(entry, fact, 1)
    }
  }
}

/** Saved view facts live here. Process, request and gate state come from the
 * owner when formatting the list, so they need no separate invalidation. */
export const createSessionList = (
  files: SessionFiles,
  sessionsRoot: string
) => {
  const entries = new Map<SessionId, Entry | HyperFailure | null>()
  const ordered: SessionId[] = []
  let stop: (() => void) | undefined
  const retries = new Map<SessionId, NodeJS.Immediate>()
  const search = (id: SessionId): number => {
    let low = 0
    let high = ordered.length
    while (low < high) {
      const middle = (low + high) >>> 1
      const candidate = ordered[middle]
      if (candidate !== undefined && candidate < id) low = middle + 1
      else high = middle
    }
    return low
  }
  const put = (id: SessionId, entry: Entry | HyperFailure | null) => {
    if (!entries.has(id)) ordered.splice(search(id), 0, id)
    entries.set(id, entry)
  }
  const forget = (id: SessionId) => {
    const retry = retries.get(id)
    if (retry !== undefined) clearImmediate(retry)
    retries.delete(id)
    if (entries.delete(id)) ordered.splice(search(id), 1)
  }
  const load = (id: SessionId) => {
    try {
      const saved = savedListSnapshot(files, id)
      const entry: Entry = {
        ...factsFrom(saved.summary),
        base: saved.base,
        definition: saved.definition,
        deferred: saved.deferred,
        resume: saved.resume,
        activeTurnId: saved.activeTurnId,
        deferredDirty: false,
        deferredMessages: 0,
        deferredReplies: new Map()
      }
      replaceDeferred(entry, saved.deferred)
      put(id, entry)
    } catch (cause) {
      put(id, unreadable(id, cause))
    }
  }

  const retry = (id: SessionId) => {
    if (retries.has(id)) return
    retries.set(
      id,
      setImmediate(() => {
        retries.delete(id)
        const entry = entries.get(id)
        if (entry instanceof HyperFailure) load(id)
        else if (entry?.deferredDirty) {
          try {
            const facts = files.withActive(id, store =>
              store.deferredViewFacts()
            )
            replaceDeferred(entry, facts)
          } catch {
            // Keep the entry dirty. A held view uses the current store and
            // schedules another refresh if the store becomes readable.
          }
        }
      })
    )
  }

  return {
    start() {
      stop ??= observeSessionViews(sessionsRoot, {
        update(id, store, update) {
          if (!isSessionId(id)) return
          const key = id as SessionId
          const entry = entries.get(key)
          const root = store.directory === files.root(id)
          if (entry === null) return
          if (entry instanceof HyperFailure) {
            retry(key)
            return
          }
          if (entry === undefined) {
            if (root && update.refresh) load(key)
            return
          }
          const retired = entry.base.retired.has(store.directory)
          if (
            retired ||
            (update.refresh &&
              (root || entry.base.directory === store.directory))
          ) {
            if (retired) files.invalidatePastDirectory(key, store.directory)
            load(key)
            return
          }
          if (entry.base.directory === store.directory)
            patch(entry, update, () => retry(key))
        },
        remove(id) {
          forget(id as SessionId)
        }
      })
    },
    seed(ids: readonly SessionId[]) {
      for (const id of ids) {
        if (entries.has(id)) continue
        try {
          // The first list can prepare archive stores a file at a time.
          if (files.hasIncarnations(id)) put(id, null)
          else load(id)
        } catch (cause) {
          put(id, unreadable(id, cause))
        }
      }
    },
    needsSeed: (id: SessionId) => entries.get(id) === null,
    ids: () => ordered,
    snapshot(
      id: SessionId,
      held: boolean,
      requests: ReadonlyMap<RequestId, OpenRequest> | undefined
    ) {
      if (entries.get(id) === null) load(id)
      const entry = entries.get(id)
      if (entry instanceof HyperFailure) {
        retry(id)
        throw entry
      }
      if (entry == null)
        throw new HyperFailure(
          'session-not-found',
          'No session exists with that id.',
          { sessionId: id }
        )
      const { summary, base, definition, queue } = entry
      let queueHold: 'stopped' | 'opened' | null = null
      if (queue.stopped || queue.parked || held) {
        let hasWork = queue.queued
        if (!hasWork) {
          if (entry.deferredDirty) {
            retry(id)
            try {
              hasWork = files.withActive(id, store =>
                store.hasHeldDeferredCommands(requests)
              )
            } catch (cause) {
              throw unreadable(id, cause)
            }
          } else {
            hasWork =
              entry.deferredMessages > 0 ||
              (requests !== undefined &&
                [...requests].some(
                  ([requestId, request]) =>
                    request.kind === 'question' &&
                    requestTurn(request) === null &&
                    entry.deferredReplies.has(requestId)
                ))
            if (!hasWork && entry.deferred.unreadable !== undefined)
              throw unreadable(id, entry.deferred.unreadable.cause)
          }
        }
        if (hasWork) queueHold = queue.stopped ? 'stopped' : 'opened'
      }
      return {
        definition: {
          ...definition,
          settings: summary.settings ?? definition.settings
        },
        summary,
        start: base.rootStart ?? summary.start ?? base.start,
        forkedFrom:
          base.forkedFrom ?? summary.forkedFrom ?? base.rootForkedFrom,
        since: entry.since ?? base.since,
        pastVendorSessionIds: base.vendorIds.filter(
          id => id !== entry.resume?.vendorSessionId
        ),
        activeTurnId: entry.activeTurnId,
        resume: entry.resume,
        queueHold
      }
    },
    close() {
      for (const retry of retries.values()) clearImmediate(retry)
      retries.clear()
      stop?.()
      stop = undefined
      entries.clear()
      ordered.length = 0
    }
  }
}
