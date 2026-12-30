import { beforeEach, expect, test, vi } from 'vitest'
import { KeeperRefusal } from '../../keeper/refusal.js'
import { createKeeperProcesses } from '../agent/process.js'

const connectKeeper = vi.hoisted(() => vi.fn())
vi.mock('../../keeper/client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../keeper/client.js')>()),
  connectKeeper
}))
beforeEach(() => void connectKeeper.mockReset())

const descriptor = {
  incarnation: 'first',
  keeper: { pid: 101, startedAt: { type: 'macos', unixSeconds: '1' } }
}

/** A Keeper whose lease someone else takes before each of our requests. */
const fixture = (ownsFolder = true) => {
  let epoch = 0
  const acquire = vi.fn(async () => {
    epoch += 1
    throw new KeeperRefusal({ code: 'stale-epoch', maxEpochSeen: epoch })
  })
  const stop = vi.fn(async () => {})
  const close = vi.fn()
  const contested = {
    descriptor,
    identify: async () => ({ maxEpochSeen: epoch, protocolVersion: 1 }),
    acquire,
    stop,
    close
  }
  connectKeeper.mockResolvedValue(contested)
  const processes = createKeeperProcesses({
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    socketRoot: 'unused',
    ownsFolder: () => ownsFolder
  })
  /** Leaves a request for the lease without its reply. */
  const cutOff = async () => {
    const closed = Promise.withResolvers<never>()
    const asked = Promise.withResolvers<void>()
    connectKeeper.mockResolvedValueOnce({
      ...contested,
      acquire: () => {
        asked.resolve()
        return closed.promise
      },
      close: () => closed.reject(new Error('closed'))
    })
    const abort = new AbortController()
    const stopping = processes.stopEnded('folder', abort.signal, undefined)
    await asked.promise
    abort.abort()
    await stopping
  }
  return { processes, contested, acquire, stop, close, cutOff }
}
const stale = { refusal: { code: 'stale-epoch' } }

test.each([
  { ownsFolder: true, requests: 2 },
  { ownsFolder: false, requests: 1 }
])('after an unanswered request, a stale epoch is asked again at most once, and only with the folder (held: $ownsFolder)', async ({
  ownsFolder,
  requests
}) => {
  const { processes, acquire, stop, close, cutOff } = fixture(ownsFolder)
  await cutOff()
  await expect(processes.connect('folder')).rejects.toMatchObject(stale)
  expect(acquire).toHaveBeenCalledTimes(requests)
  expect(close).toHaveBeenCalled()
  expect(stop).not.toHaveBeenCalled()
})

test('without an unanswered request in the folder, a stale epoch is passed on at once', async () => {
  const { processes, acquire, stop, cutOff } = fixture()
  await cutOff()
  await expect(
    processes.stopEnded('another', new AbortController().signal, undefined)
  ).resolves.toMatchObject({ error: stale })
  expect(acquire).toHaveBeenCalledTimes(1)
  expect(stop).not.toHaveBeenCalled()
})

test.each([
  { fresh: { ...descriptor, incarnation: 'second' }, seenGone: false },
  {
    fresh: { ...descriptor, keeper: { ...descriptor.keeper, pid: 102 } },
    seenGone: false
  },
  { fresh: { ...descriptor, incarnation: 'second' }, seenGone: true }
])('an unanswered request to an ended Keeper is forgotten once a fresh one is in its folder (%#)', async ({
  fresh,
  seenGone
}) => {
  const { processes, contested, acquire, cutOff } = fixture()
  await cutOff()
  if (seenGone) {
    connectKeeper.mockRejectedValueOnce(
      Object.assign(new Error('gone'), { code: 'ENOENT' })
    )
    await expect(processes.connect('folder')).resolves.toBe(null)
  }
  const keeper = { ...contested, descriptor: fresh }
  connectKeeper.mockResolvedValue(keeper)
  // Connecting takes no lease, and a stale epoch is not asked again.
  await expect(processes.connect('folder')).resolves.toBe(keeper)
  expect(acquire).not.toHaveBeenCalled()
  await expect(
    processes.stopEnded('folder', new AbortController().signal, undefined)
  ).resolves.toMatchObject({ error: stale })
  expect(acquire).toHaveBeenCalledTimes(1)
})
