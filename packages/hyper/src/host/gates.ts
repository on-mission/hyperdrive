import type { SessionId } from '../events/values.js'

/** Whether a session may take work now. Waking its agent is up to the caller. */
export const createGates = () => {
  const changing = new Set<SessionId>()
  const held = new Set<SessionId>()
  const stopped = new Set<SessionId>()
  return {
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
