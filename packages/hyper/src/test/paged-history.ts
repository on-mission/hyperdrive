/**
 * Gives a test host built on readHistory the paged reads too, one row per
 * page, so every read through it also proves a page split changes nothing.
 */
export const withPages = <
  Host extends {
    readHistory: () => {
      entries: readonly unknown[]
      definition: unknown
      historyRevision: number
      resume?: unknown
    }
  }
>(
  host: Host
) => ({
  ...host,
  historySnapshot: () => {
    const history = host.readHistory()
    return {
      ...history,
      resume: history.resume,
      through: undefined,
      version: String(history.historyRevision)
    }
  },
  prepareHistory: async () => undefined,
  guardHistoryEpoch: () => ({
    assertOpen: () => undefined,
    check: () => true,
    close: () => undefined
  }),
  *historyPages(view: { entries: readonly unknown[] }) {
    for (const row of view.entries) yield [row]
  }
})
