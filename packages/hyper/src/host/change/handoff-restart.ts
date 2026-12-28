import type { Failure, JsonValue } from '../../events/values.js'
import { unavailableResume } from '../agent/missing-resume.js'
import { loadLegacyHandoff } from '../files/pending-handoff.js'
import type { SessionFiles } from '../files/session-files.js'
import type { DurableSessionStore } from '../session-store.js'

/** Decide whether a pending handoff needs a fresh agent. */
export const pendingHandoffRestart = (
  files: SessionFiles,
  store: DurableSessionStore<JsonValue>,
  confirmedMissing = false
): { fresh: boolean } | { refused: Failure } => {
  loadLegacyHandoff(files, store)
  const state = store.state()
  if (state.pendingHandoff == null) return { fresh: false }
  if (state.resumeStatus === 'unknown')
    return { refused: unavailableResume(store)! }
  return {
    fresh:
      state.resume === undefined ||
      state.resumeStatus === 'missing' ||
      confirmedMissing
  }
}
