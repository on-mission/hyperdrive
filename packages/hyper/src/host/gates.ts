import type { SessionId } from '../events/values.js'

/** Whether a session may take work now. Waking its agent is up to the caller. */
export const createGates = () => {
  const recovering = new Set<SessionId>()
  const changing = new Set<SessionId>()
  const held = new Set<SessionId>()
  const stopped = new Set<SessionId>()
  return {
    startRecovery: (id: SessionId) => recovering.add(id),
    finishRecovery: (id: SessionId) => recovering.delete(id),
    isRecovering: (id: SessionId) => recovering.has(id),
    startChange: (id: SessionId) => {
      changing.add(id)
    },
    endChange: (id: SessionId) => {
      changing.delete(id)
    },
    isChanging: (id: SessionId) => changing.has(id),
    hold: (id: SessionId, reason?: 'stop') => {
      if (reason === 'stop') stopped.add(id)
      held.add(id)
    },
    isHeld: (id: SessionId) => held.has(id),
    isStopped: (id: SessionId) => stopped.has(id),
    /** Returns whether the session was held. */
    release: (id: SessionId) => {
      stopped.delete(id)
      return held.delete(id)
    }
  }
}

export type Gates = ReturnType<typeof createGates>
