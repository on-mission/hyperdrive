import type { SessionId } from '../events/values.js'

export type Slot = 'active' | 'candidate'

/** Which agents run, and which candidates wait to take over from them. */
export const createRoster = <Agent extends { visible: boolean }>() => {
  const active = new Map<SessionId, Agent>()
  const candidates = new Map<SessionId, Agent>()
  const map = (slot: Slot) => (slot === 'active' ? active : candidates)
  return {
    get: (id: SessionId, slot: Slot = 'active') => map(slot).get(id),
    has: (id: SessionId) => active.has(id),
    set: (id: SessionId, agent: Agent, slot: Slot = 'active') => {
      map(slot).set(id, agent)
    },
    remove: (id: SessionId, slot: Slot = 'active') => {
      map(slot).delete(id)
    },
    promote: (id: SessionId, candidate: Agent) => {
      candidates.delete(id)
      candidate.visible = true
      active.set(id, candidate)
    },
    all: () => [...active.values(), ...candidates.values()],
    clear: () => {
      active.clear()
      candidates.clear()
    }
  }
}

export type Roster<Agent extends { visible: boolean }> = ReturnType<
  typeof createRoster<Agent>
>
