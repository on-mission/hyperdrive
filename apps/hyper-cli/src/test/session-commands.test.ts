import type {
  SessionManager,
  SharedEntry,
  TurnOutcome
} from '@on-mission/hyperdrive'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi
} from 'vitest'
import { runSend, runStart } from '../session-commands.js'

type SendRoute = Awaited<ReturnType<SessionManager['send']>>

// An explicit data folder, so the macOS-only default is never resolved.
const dataFolder = '/tmp/hyper-cli-session-test'

// CI runs on Linux: pin that here so a macOS-only path fails on any OS.
const platform = Object.getOwnPropertyDescriptor(process, 'platform')
beforeAll(() => {
  Object.defineProperty(process, 'platform', { value: 'linux' })
})
afterAll(() => {
  if (platform !== undefined)
    Object.defineProperty(process, 'platform', platform)
})

const completed = (outcome: TurnOutcome, turnId?: string): SharedEntry => {
  const fields = {
    formatVersion: 1,
    id: `completed-${turnId ?? 'no-id'}`,
    sessionId: 'session-1',
    at: 2,
    type: 'turn.completed',
    ...(turnId === undefined ? {} : { turnId })
  } as const
  return outcome === 'failed'
    ? { ...fields, outcome, error: 'The turn failed.' }
    : { ...fields, outcome }
}

const harness = vi.hoisted(() => {
  type State = {
    mode: 'start' | 'send'
    route: SendRoute
    history: SharedEntry[]
    beforeSend: SharedEntry[]
    duringSend: SharedEntry[]
    afterSend: SharedEntry[]
    onEntry: ((entry: SharedEntry) => void) | null
  }
  const fresh = (): State => ({
    mode: 'send',
    route: 'started',
    history: [],
    beforeSend: [],
    duringSend: [],
    afterSend: [],
    onEntry: null
  })
  const current: { state: State } = { state: fresh() }
  const emit = (entries: SharedEntry[]) => {
    for (const entry of entries) current.state.onEntry?.(entry)
  }
  const manager = {
    listCatalogue: vi.fn(async () => ({
      defaultModelId: 'model',
      models: [{ id: 'model', hidden: false }]
    })),
    startSession: vi.fn(async () => ({ sessionId: 'session-1' })),
    getSession: vi.fn(async () => ({ provider: 'grok-cli' })),
    read: vi.fn(
      async (_options: object, onEntry: (entry: SharedEntry) => void) => {
        for (const entry of current.state.history) onEntry(entry)
      }
    ),
    send: vi.fn(async () => {
      const route = current.state.route
      emit(current.state.duringSend)
      setTimeout(() => emit(current.state.afterSend), 0)
      return route
    }),
    subscribe: vi.fn(
      async (_options: object, onEntry: (entry: SharedEntry) => void) => {
        current.state.onEntry = onEntry
        emit(current.state.beforeSend)
        if (current.state.mode === 'start')
          queueMicrotask(() => emit(current.state.afterSend))
        return () => undefined
      }
    )
  }
  return { current, fresh, manager }
})

vi.mock('@on-mission/hyperdrive', async importOriginal => ({
  ...(await importOriginal()),
  connectSessionManager: async () => harness.manager
}))

vi.mock('../providers.js', () => ({
  providerHelp: () => [],
  requireProvider: () => ({ displayName: 'Grok CLI' })
}))

vi.mock('../render.js', () => ({
  createPen: () => ({}),
  renderLog: () => undefined,
  renderHuman: () => undefined,
  breakLine: () => undefined,
  unreachable: (value: never): never => {
    throw new Error(String(value))
  }
}))

beforeEach(() => {
  harness.current.state = harness.fresh()
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})

afterEach(() => {
  process.exitCode = 0
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

test('send reports a handed-over message', async () => {
  harness.current.state.route = 'handed-over'
  await runSend(['session-1', 'hello', '--data', dataFolder])
  expect(process.stdout.write).toHaveBeenCalledWith(
    'Handed over the message.\n'
  )
})

test('start read-back reports a failed completed turn without a live event', async () => {
  harness.current.state.mode = 'start'
  harness.current.state.history = [completed('failed', 'turn-new')]
  await runStart([
    'grok-cli',
    'hello',
    '--folder',
    '/tmp',
    '--data',
    dataFolder
  ])
  expect(process.exitCode).toBe(1)
})

test('start read-back takes the first completed turn, not a later one', async () => {
  harness.current.state.mode = 'start'
  harness.current.state.history = [
    completed('failed', 'turn-new'),
    completed('completed', 'turn-later')
  ]
  await runStart([
    'grok-cli',
    'hello',
    '--folder',
    '/tmp',
    '--data',
    dataFolder
  ])
  expect(process.exitCode).toBe(1)
})

test.each<TurnOutcome>([
  'failed',
  'completed'
])('start exits according to a %s turn', async outcome => {
  harness.current.state.mode = 'start'
  harness.current.state.afterSend = [completed(outcome, 'turn-new')]
  await runStart([
    'grok-cli',
    'hello',
    '--folder',
    '/tmp',
    '--data',
    dataFolder,
    '--json'
  ])
  expect(process.exitCode ?? 0).toBe(outcome === 'failed' ? 1 : 0)
})

test.each<TurnOutcome>([
  'failed',
  'completed'
])('attached send exits according to a %s turn', async outcome => {
  harness.current.state.afterSend = [completed(outcome, 'turn-new')]
  await runSend([
    'session-1',
    'hello',
    '--data',
    dataFolder,
    '--attach',
    '--json'
  ])
  expect(process.exitCode ?? 0).toBe(outcome === 'failed' ? 1 : 0)
})
