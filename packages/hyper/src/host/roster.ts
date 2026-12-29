import type { SessionId } from '../events/values.js'

export type Slot = 'active' | 'candidate'

/** Which agents run, and which candidates wait to take over from them. */
export const createRoster = <Agent extends { visible: boolean }>() => {
  const active = new Map<SessionId, Agent>()
  const candidates = new Map<SessionId, Agent>()
  const waiters = new Map<SessionId, Set<() => void>>()
  const notify = (id: SessionId) => {
    for (const wake of waiters.get(id) ?? []) wake()
  }
  const map = (slot: Slot) => (slot === 'active' ? active : candidates)
  return {
    get: (id: SessionId, slot: Slot = 'active') => map(slot).get(id),
    has: (id: SessionId) => active.has(id),
    watch(id: SessionId, wake: () => void): () => void {
      const current = waiters.get(id) ?? new Set<() => void>()
      waiters.set(id, current)
      current.add(wake)
      return () => {
        current.delete(wake)
        if (current.size === 0) waiters.delete(id)
      }
    },
    set: (id: SessionId, agent: Agent, slot: Slot = 'active') => {
      map(slot).set(id, agent)
      notify(id)
    },
    remove: (id: SessionId, slot: Slot = 'active') => {
      map(slot).delete(id)
      notify(id)
    },
    promote: (id: SessionId, candidate: Agent) => {
      candidates.delete(id)
      candidate.visible = true
      active.set(id, candidate)
      notify(id)
    },
    all: () => [...active.values(), ...candidates.values()],
    clear: () => {
      active.clear()
      candidates.clear()
      for (const id of waiters.keys()) notify(id)
    }
  }
}

export type Roster<Agent extends { visible: boolean }> = ReturnType<
  typeof createRoster<Agent>
>
