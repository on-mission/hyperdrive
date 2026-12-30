import type { KeeperPort } from '../../keeper/port.js'
import { KeeperRefusal } from '../../keeper/refusal.js'

/**
 * The same Keeper, noting the errors of calls that failed for any reason but
 * its own refusal. An error counts only if it is what ended the work: one from
 * cleanup says nothing about why the work failed.
 */
export const reportLost = (
  keeper: KeeperPort,
  lost: Set<unknown>
): KeeperPort => {
  const reaching = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call()
    } catch (error) {
      if (!(error instanceof KeeperRefusal)) lost.add(error)
      throw error
    }
  }
  return {
    identify: () => reaching(() => keeper.identify()),
    acquire: (epoch, version) => reaching(() => keeper.acquire(epoch, version)),
    watch: from => ({
      [Symbol.asyncIterator]() {
        let items: ReturnType<typeof open> | undefined
        const open = () => keeper.watch(from)[Symbol.asyncIterator]()
        return {
          next: () =>
            reaching(async () => {
              items ??= open()
              return items.next()
            }),
          return: async () =>
            (await items?.return?.()) ?? { done: true, value: undefined }
        }
      }
    }),
    write: (lease, input) => reaching(() => keeper.write(lease, input)),
    note: (lease, input) => reaching(() => keeper.note(lease, input)),
    ack: (lease, input) => reaching(() => keeper.ack(lease, input)),
    release: lease => reaching(() => keeper.release(lease))
  }
}
