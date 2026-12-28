/** Which prompts have not started a turn yet. */
export const createOpenPrompts = (ids: Iterable<string>) => {
  const pending = new Map<string, PromiseWithResolvers<void>>()
  const submitted = (id: string) => {
    if (!pending.has(id)) pending.set(id, Promise.withResolvers<void>())
  }
  const settle = (id: string) => {
    pending.get(id)?.resolve()
    pending.delete(id)
  }
  for (const id of ids) submitted(id)
  return {
    has: (id: string) => pending.has(id),
    submitted,
    settle,
    settleAll: () => {
      for (const id of pending.keys()) settle(id)
    },
    first: () => pending.values().next().value?.promise,
    wait: (id: string) => pending.get(id)?.promise,
    any: () => pending.size > 0
  }
}
