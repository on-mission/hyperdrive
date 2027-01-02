import { join, resolve } from 'node:path'
import { assertIdentifier } from '../events/id.js'
import { HyperFailure } from '../failure.js'

/** The data folder's absolute path, from the caller's value. */
export const resolveDataFolder = (root: string): string => {
  if (root.length === 0) {
    throw new HyperFailure('invalid-request', 'The data folder is not valid.')
  }
  return resolve(root)
}

const deletedPrefix = '.deleted.'

/**
 * The one owner of the data folder's layout. Every other module asks here
 * for a path and never joins a name onto the data folder itself.
 *
 *   sessions/<id>/               a session's folder, removed whole on delete
 *   sessions/<id>/session.sqlite  durable session records
 *   sessions/<id>/derived.sqlite  what is built from them; safe to delete
 *                                while no host is running
 *   sessions/<id>/derived.saved.sqlite  its copy for after a restart; the same
 *   sessions/.deleted.<id>.<n>/  a deleted session's folder, renamed here
 *                                first and swept when a manager opens
 *   deleted-sessions.jsonl       the vendor sessions of deleted sessions
 *   endpoint.json                where the served manager listens
 *   capability-token             the served manager's token
 *   host-lock.sqlite           one writer per data folder
 *   providers/<id>/              a provider's own files
 *   usage/history-cache.json     records derived from vendor history files
 */
export const dataFolder = {
  forkRetention: (root: string): string =>
    join(root, 'retained-history', 'ownership.sqlite'),
  retainedStore: (root: string, id: string): string => {
    assertIdentifier(id, 'The physical store id is not valid.')
    return join(root, 'retained-history', id)
  },
  sessions: (root: string): string => join(root, 'sessions'),
  /**
   * Where a deleted session's folder is moved before it is removed. The
   * name is never a session id, so listing sessions passes over it.
   */
  deletedSession: (root: string, sessionId: string, mark: string): string => {
    assertIdentifier(sessionId, 'The session id is not valid.')
    assertIdentifier(mark, 'The deletion mark is not valid.')
    return join(root, 'sessions', `${deletedPrefix}${sessionId}.${mark}`)
  },
  /** Whether a name in the sessions folder is a deleted session's folder. */
  isDeletedSession: (name: string): boolean => name.startsWith(deletedPrefix),
  deletedSessions: (root: string): string =>
    join(root, 'deleted-sessions.jsonl'),
  endpoint: (root: string): string => join(root, 'endpoint.json'),
  token: (root: string): string => join(root, 'capability-token'),
  provider: (root: string, providerId: string): string => {
    assertIdentifier(providerId, 'The provider id is not valid.')
    return join(root, 'providers', providerId)
  },
  usageHistoryCache: (root: string): string =>
    join(root, 'usage', 'history-cache.json')
}
