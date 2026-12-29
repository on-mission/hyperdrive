import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import * as keeperClient from '../../keeper/client.js'
import { FakeKeeper, incarnation, sessionId } from '../../test/fake-keeper.js'
import { fakeProvider, fixtureDefinition } from '../../test/fake-provider.js'
import { createAgentRunner, type LiveAgent } from '../agent/live.js'
import { createAllSessions } from '../all-sessions.js'
import { createCarryOutReplacement } from '../change/carry-out-replacement.js'
import { createTakeAway } from '../change/take-away.js'
import { createGates } from '../gates.js'
import { createRoster } from '../roster.js'
import { DurableSessionStore } from '../session-store.js'

test('a failed candidate-spawned write closes the unregistered candidate', async () => {
  const store = { close: vi.fn() }
  const keeper = { close: vi.fn() }
  const run = vi.fn()
  const createStore = vi
    .spyOn(DurableSessionStore, 'create')
    .mockReturnValue(store as never)
  const connectKeeper = vi
    .spyOn(keeperClient, 'connectKeeper')
    .mockResolvedValue(keeper as never)
  try {
    const signal = new AbortController().signal
    const saveError = Error('cannot save candidate-spawned')
    const index = {
      saveReplacement: vi.fn(() => {
        throw saveError
      })
    }
    const { trackReplacement } = createCarryOutReplacement({
      context: {
        lifecycle: {
          signal: () => signal,
          phase: () => 'releasing',
          track: (pending: Promise<unknown>) => pending
        },
        files: {
          root: () => 'unused',
          active: () => 'unused',
          incarnation: () => 'unused'
        },
        roster: { get: () => undefined },
        providerFor: () => ({ id: 'fake' }),
        runner: { run }
      },
      attach: {},
      abandonment: {}
    } as never)

    await expect(
      trackReplacement(
        index as never,
        {
          input: { sessionId, mode: { kind: 'fresh' } },
          definition: { providerId: 'fake' },
          result: { to: incarnation },
          step: 'planned'
        } as never
      )
    ).resolves.toMatchObject({
      refused: { code: 'replacement-unavailable', message: saveError.message }
    })
    expect(index.saveReplacement).toHaveBeenCalledWith(
      expect.objectContaining({ step: 'candidate-spawned' })
    )
    expect(run).not.toHaveBeenCalled()
    expect(keeper.close).toHaveBeenCalledOnce()
    expect(store.close).toHaveBeenCalledOnce()
  } finally {
    connectKeeper.mockRestore()
    createStore.mockRestore()
  }
})

test('stop-all during candidate identify closes each handle once and preserves the startup failure', async () => {
  const sessionsRoot = await mkdtemp(join(tmpdir(), 'hyper-stop-candidate-'))
  try {
    const directory = join(sessionsRoot, sessionId)
    await mkdir(directory)
    const definition = {
      sessionId,
      incarnation,
      providerId: 'fake',
      settings: { folder: directory }
    }
    const startup = Promise.withResolvers<never>()
    const identifying = Promise.withResolvers<void>()
    const keeper = {
      identify: () => {
        identifying.resolve()
        return startup.promise
      },
      close: vi.fn()
    }
    let storeClosed = false
    const store = {
      definition,
      directory,
      state: () => ({ settled: [] }),
      submittedPromptsAwaitingStart: () => ({ pending: [], unreadable: [] }),
      close: vi.fn(() => {
        if (storeClosed) throw Error('database is not open')
        storeClosed = true
      })
    }
    const roster = createRoster<LiveAgent>()
    const work = new AbortController()
    const lifecycle = {
      signal: () => work.signal,
      epoch: () => 1,
      phase: () => 'live',
      attachSignal: () => undefined,
      whileCancelled: (error: unknown, action: () => Promise<void>) => {
        work.abort(error)
        return action()
      }
    }
    const files = {
      folders: async () => [directory],
      openActive: () => {
        throw Error('fixture has no saved active store')
      }
    }
    const processes = {
      launchesSettled: async () => {},
      connect: vi.fn(async () => null),
      exited: async () => {}
    }
    const provider = { id: 'fake', support: { fork: {} }, agent: {} }
    const runner = createAgentRunner({
      hooks: {},
      roster,
      lifecycle
    } as never)
    const takeAway = createTakeAway({
      processes,
      roster,
      lifecycle,
      providerFor: () => provider
    } as never)
    const { stopAll } = createAllSessions({
      sessionsRoot,
      files,
      roster,
      lifecycle,
      processes,
      takeAway,
      attach: { settled: async () => {} }
    } as never)
    const starting = runner.run(
      store as never,
      keeper as never,
      provider as never,
      false
    )
    await Promise.race([
      identifying.promise,
      starting.then(() => {
        throw Error('candidate never called identify')
      })
    ])
    const candidate = roster.get(sessionId, 'candidate')
    expect(candidate).toBeDefined()
    const stopping = stopAll()
    // The lifecycle abort closes the client to unblock startup. Keep identify
    // pending until stopAll also removes the candidate and joins its pump.
    await vi.waitFor(() =>
      expect(roster.get(sessionId, 'candidate')).toBeUndefined()
    )
    expect(candidate?.controller.signal.aborted).toBe(true)
    startup.reject(Error('identify failed'))
    await Promise.all([
      expect(starting).resolves.toMatchObject({
        failure: { code: 'pump-failed', message: 'Error: identify failed' }
      }),
      stopping
    ])
    expect(processes.connect).toHaveBeenCalledWith(directory)
    expect(store.close).toHaveBeenCalledOnce()
    expect(keeper.close).toHaveBeenCalledOnce()
  } finally {
    await rm(sessionsRoot, { recursive: true, force: true })
  }
})

test('startup refuses while take-away owns a pump with a withheld final identify', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hyper-withheld-identify-'))
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(
      sessionId,
      incarnation,
      { folder: directory },
      {
        tools: [],
        hash: 'none'
      }
    )
  )
  const closeStore = vi.spyOn(store, 'close')
  const withholding = Promise.withResolvers<void>()
  const withheld = Promise.withResolvers<never>()
  void withheld.promise.catch(() => undefined)
  let stopping: Promise<void> | undefined
  const port = new FakeKeeper().connect()
  const provider = fakeProvider()
  const roster = createRoster<LiveAgent>()
  const processes = {
    connect: vi.fn(async () => null),
    exited: async () => {}
  }
  const takeAway = createTakeAway({
    processes,
    roster,
    lifecycle: { attachSignal: () => undefined },
    providerFor: () => provider
  } as never)
  const client = {
    ...port,
    identify: () => {
      if (stopping === undefined) return port.identify()
      withholding.resolve()
      return withheld.promise
    },
    close: vi.fn(() =>
      withheld.reject(Error('Keeper control connection closed'))
    )
  }
  const runner = createAgentRunner({
    hooks: {
      onLive: () => {
        stopping = takeAway(directory, sessionId)
        void stopping.catch(() => undefined)
      }
    },
    files: { withIndex: vi.fn() },
    roster,
    gates: createGates(),
    lifecycle: {
      phase: () => 'live',
      epoch: () => 1,
      signal: () => new AbortController().signal
    }
  } as never)
  try {
    await expect(
      runner.run(store, client as never, provider)
    ).resolves.toMatchObject({
      failure: {
        code: 'keeper-exited',
        message: 'The agent was stopped during startup.'
      }
    })
    await withholding.promise
    expect(closeStore).not.toHaveBeenCalled()
    expect(client.close).not.toHaveBeenCalled()
    expect(stopping).toBeDefined()
    await stopping
    expect(processes.connect).toHaveBeenCalledWith(directory)
    expect(client.close).toHaveBeenCalledOnce()
    expect(closeStore).toHaveBeenCalledOnce()
  } finally {
    withheld.reject(Error('fixture cleanup'))
    await stopping?.catch(() => undefined)
    if (closeStore.mock.calls.length === 0) store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
