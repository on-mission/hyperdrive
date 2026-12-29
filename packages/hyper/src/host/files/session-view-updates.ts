import { basename, dirname } from 'node:path'
import type { JsonValue } from '../../events/values.js'
import type { RequestId } from '../../keeper/record.js'
import type {
  DurableSessionStore,
  HistorySummary,
  SessionDefinition
} from '../session-store.js'

type Store = DurableSessionStore<JsonValue>
export type DeferredViewFact = true | RequestId
export type DeferredViewFacts = {
  items: Map<string, DeferredViewFact>
  barrier?: string
  unreadable?: { cause: unknown }
}
export type StoreViewUpdate = {
  definition?: SessionDefinition
  state?: ReturnType<Store['snapshotState']>
  summary?: HistorySummary
  deferred?: Map<string, DeferredViewFact | null>
  refresh?: true
}
type Observer = {
  update: (id: string, store: Store, update: StoreViewUpdate) => void
  remove: (id: string) => void
}
const observers = new Map<string, Observer>()

/** One registration per owned data folder. Only the manager holding the
 * folder lease registers, and it unregisters before releasing the folder. */
export const observeSessionViews = (
  sessionsRoot: string,
  observer: Observer
) => {
  observers.set(sessionsRoot, observer)
  return () => {
    if (observers.get(sessionsRoot) === observer) observers.delete(sessionsRoot)
  }
}

export const sessionViewObserver = (directory: string) => {
  const parent = dirname(directory)
  const session =
    basename(parent) === 'incarnations' ? dirname(parent) : directory
  const root = dirname(session)
  const id = basename(session)
  return () => {
    const observer = observers.get(root)
    return observer === undefined
      ? undefined
      : (store: Store, update: StoreViewUpdate) =>
          observer.update(id, store, update)
  }
}

export const removeSessionView = (root: string): void =>
  observers.get(dirname(root))?.remove(basename(root))
