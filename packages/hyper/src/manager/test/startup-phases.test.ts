import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { DurableSessionStore } from '../../host/session-store.js'
import {
  beginStartupCatchUp,
  createStartupPhases,
  inheritedStartup,
  recordStartup,
  startupPhaseNames,
  timeStartup,
  withStartupPhases
} from '../../host/startup-phases.js'
import type { AnyProvider as Provider } from '../../providers/contract.js'
import { incarnation } from '../../test/fake-keeper.js'
import { createSessionManager, type Diagnostic } from '../public.js'

const clause = (message: string, phase: string): string => {
  const start = message.indexOf(`${phase} `)
  let end = message.length
  for (const name of startupPhaseNames) {
    if (name === phase) continue
    const at = message.indexOf(` ${name} `, start)
    if (at !== -1 && at < end) end = at
  }
  return message.slice(start, end).trim()
}

test('startup phases sum per session and name the slowest', async () => {
  const phases = createStartupPhases()
  phases.add('store-open', 2, 'slow')
  phases.add('store-open', 2, 'slow')
  phases.add('store-open', 3, 'fast')
  phases.add('folder-lease', 4)
  phases.add('keeper-connect', 5, 'first')
  phases.add('keeper-connect', 5, 'second')
  phases.add('keeper-identify', 4, 'live')
  phases.add('keeper-identify', 6, 'live')
  phases.add('incarnation-scan', 30)
  phases.add('incarnation-scan', 5, 'small')
  phases.add('store-enumeration', 1, 'bad id')
  const message = phases.format(12.34)
  expect(message.startsWith('Startup phases wallMs=12.3 ')).toBe(true)
  expect(clause(message, 'store-open')).toBe(
    'store-open totalMs=7.0 maxMs=4.0 slowest=slow'
  )
  expect(clause(message, 'folder-lease')).toBe(
    'folder-lease totalMs=4.0 maxMs=4.0'
  )
  expect(clause(message, 'keeper-connect')).toBe(
    'keeper-connect totalMs=10.0 maxMs=5.0 slowest=first'
  )
  expect(clause(message, 'keeper-identify')).toBe(
    'keeper-identify totalMs=10.0 maxMs=10.0 slowest=live'
  )
  expect(clause(message, 'incarnation-scan')).toBe(
    'incarnation-scan totalMs=35.0 maxMs=30.0'
  )
  expect(clause(message, 'store-enumeration')).toBe(
    'store-enumeration totalMs=1.0 maxMs=1.0'
  )
  for (const name of startupPhaseNames)
    expect(message).toContain(`${name} totalMs=`)
  recordStartup('folder-lease', undefined, 9)
  expect(phases.format(1)).toContain('folder-lease totalMs=4.0')
  withStartupPhases(phases, () => recordStartup('folder-lease', undefined, 9))
  expect(phases.format(1)).toContain('folder-lease totalMs=13.0 maxMs=9.0')
  let ran = false
  withStartupPhases(phases, () => {
    setImmediate(() => {
      recordStartup('store-open', 'after-open', 80)
      timeStartup('index-metadata', 'after-open', () => undefined)
      ran = true
    })
  })
  phases.close()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(ran).toBe(true)
  expect(phases.closed).toBe(true)
  expect(clause(phases.format(1), 'store-open')).toBe(
    'store-open totalMs=0.0 maxMs=0.0'
  )
  expect(clause(phases.format(1), 'index-metadata')).toBe(
    'index-metadata totalMs=0.0 maxMs=0.0'
  )
})

test('startup is split around the attach, and keeps the slowest catch-up', async () => {
  const spans = (message: string) =>
    ['wallMs', 'beforeAttachMs', 'attachMs', 'afterAttachMs'].map(name =>
      Number(message.match(new RegExp(` ${name}=(-?[\\d.]+)`))?.[1])
    )
  const began = performance.now()
  const phases = createStartupPhases()
  // An attach that was never reached leaves all the time before it.
  expect(spans(phases.format(5))).toEqual([5, 5, 0, 0])
  await setTimeout(20)
  const end = phases.beginAttach()
  await setTimeout(40)
  end()
  await setTimeout(20)
  const [wall, before, attach, after] = spans(
    phases.format(performance.now() - began)
  ) as [number, number, number, number]
  expect(before).toBeGreaterThan(15)
  expect(attach).toBeGreaterThan(35)
  expect(after).toBeGreaterThan(15)
  expect(Math.abs(before + attach + after - wall)).toBeLessThan(0.3)

  const catchUp = {
    rows: 1,
    bytes: 2,
    foldMs: 3,
    commitMs: 4,
    slices: 5,
    longestSliceMs: 6
  }
  phases.addCatchUp({ sessionId: 'quick', ms: 5, ...catchUp })
  phases.addCatchUp({ sessionId: 'slow', ms: 9, ...catchUp, rows: 7 })
  phases.addCatchUp({ sessionId: 'middle', ms: 6, ...catchUp })
  expect(phases.format(1)).toMatch(
    /slowest-catch-up session=slow ms=9\.0 rows=7 bytes=2 foldMs=3\.0 commitMs=4\.0 slices=5 longestSliceMs=6\.0$/
  )
  phases.close()
  expect(phases.format(1)).not.toContain('slowest-catch-up')
})

test('the histogram uses disjoint buckets and accepts in-flight replay after startup seals', () => {
  const phases = createStartupPhases()
  const facts = {
    rows: 0,
    bytes: 0,
    foldMs: 0,
    commitMs: 0,
    slices: 0,
    longestSliceMs: 0
  }
  phases.addCatchUp({ ...facts, sessionId: 'fast', ms: 9.9 })
  phases.seal()
  phases.add('store-open', 1_000, 'late-store')
  for (const ms of [10, 100, 1_000, 3_000, 10_000, 11_234.5])
    phases.addCatchUp({ ...facts, sessionId: `session-${ms}`, ms })
  phases.addCatchUp({ ...facts, sessionId: 'cancelled', ms: 20_000 }, false)
  const message = phases.format(20)
  expect(message).toContain(
    'catch-up-histogram lt10ms=1 lt100ms=1 lt1s=1 lt3s=1 lt10s=1 gte10s=2 maxMs=11234.5 incomplete=1'
  )
  expect(message).toContain('store-open totalMs=0.0')
  expect(message).toContain('Startup phases wallMs=20.0')
  phases.close()
  phases.addCatchUp({ ...facts, sessionId: 'after-close', ms: 10 })
  expect(phases.format(20)).toContain(
    'catch-up-histogram lt10ms=0 lt100ms=0 lt1s=0 lt3s=0 lt10s=0 gte10s=0 maxMs=0.0 incomplete=0'
  )
})

test('a catch-up reports the longest it held the event loop in one go', async () => {
  const phases = createStartupPhases()
  const catchUp = withStartupPhases(phases, () => beginStartupCatchUp('one'))
  if (catchUp === undefined) throw Error('Startup is being recorded.')
  const work = (part: 'fold' | 'commit', ms: number) => {
    const end = catchUp[part]()
    const from = performance.now()
    while (performance.now() - from < ms);
    end()
  }
  const firstFrom = performance.now()
  // Awaiting a settled promise does not hand the loop back.
  work('fold', 20)
  await Promise.resolve()
  work('commit', 20)
  const first = performance.now() - firstFrom
  await setTimeout(60)
  const lastFrom = performance.now()
  work('fold', 5)
  catchUp.end()
  const last = performance.now() - lastFrom
  await setTimeout(1)
  const [, slices, longest] =
    phases.format(1).match(/ slices=(\d+) longestSliceMs=([\d.]+)$/) ?? []
  expect(slices).toBe('2')
  expect(Number(longest)).toBeGreaterThanOrEqual(39)
  // The wait between the two is not part of either. The report rounds to 0.1.
  expect(Number(longest)).toBeLessThanOrEqual(Math.max(first, last) + 0.1)
  // Outside startup and outside a reported run nothing is timed.
  expect(beginStartupCatchUp('unreported')).toBeUndefined()
})

const sessionStore = (dataDirectory: string, sessionId: string) => {
  DurableSessionStore.create(join(dataDirectory, 'sessions', sessionId), {
    sessionId: sessionId as SessionId,
    providerId: 'fake',
    incarnation,
    bodyVersion: 1,
    settings: {},
    declaredTools: { tools: [], hash: 'empty' }
  }).close()
}

test('createSessionManager reports startup phases only through report', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-startup-phases-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const sessionId = 'startup-session'
  sessionStore(join(root, 'data'), sessionId)
  const reports: Diagnostic[] = []
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true)
  const manager = await createSessionManager({
    dataDirectory: join(root, 'data'),
    providers: [],
    keeperBinary: 'unused',
    report: diagnostic => reports.push(diagnostic)
  })
  try {
    const startup = reports.filter(diagnostic =>
      diagnostic.message.startsWith('Startup phases ')
    )
    expect(startup).toHaveLength(1)
    const message = startup[0]?.message ?? ''
    expect(message).toMatch(
      /wallMs=\S+ beforeAttachMs=\d+\.\d attachMs=\d+\.\d afterAttachMs=\d+\.\d /
    )
    for (const name of startupPhaseNames)
      expect(clause(message, name)).toMatch(
        new RegExp(`^${name} totalMs=\\d+\\.\\d maxMs=\\d+\\.\\d`)
      )
    expect(clause(message, 'folder-lease')).not.toContain('slowest=')
    expect(clause(message, 'store-open')).toContain(`slowest=${sessionId}`)
    expect(clause(message, 'index-metadata')).toContain(`slowest=${sessionId}`)
    expect(
      stderr.mock.calls.map(call => String(call[0])).join('')
    ).not.toContain('Startup phases')
  } finally {
    stderr.mockRestore()
    await manager.close()
  }

  const quiet = await mkdtemp(join(tmpdir(), 'hyper-startup-quiet-'))
  onTestFinished(() => rm(quiet, { recursive: true, force: true }))
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const bare = await createSessionManager({
    dataDirectory: join(quiet, 'data'),
    providers: [],
    keeperBinary: 'unused'
  })
  try {
    expect(
      write.mock.calls.map(call => String(call[0])).join('')
    ).not.toContain('Startup phases')
  } finally {
    write.mockRestore()
    await bare.close()
  }
})

test('a task spawned under attach does not time work after open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-startup-after-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  sessionStore(join(root, 'data'), 'startup-session')
  const startup = await import('../../host/startup-phases.js')
  const realCreate = startup.createStartupPhases
  const adds: string[] = []
  const create = vi
    .spyOn(startup, 'createStartupPhases')
    .mockImplementation(() => {
      const phases = realCreate()
      const add = phases.add.bind(phases)
      phases.add = (phase, ms, sessionId) => {
        adds.push(phase)
        add(phase, ms, sessionId)
      }
      return phases
    })
  let releaseLate: (() => void) | undefined
  const gate = new Promise<void>(resolve => {
    releaseLate = resolve
  })
  let finishLate: (() => void) | undefined
  const lateFinished = new Promise<void>(resolve => {
    finishLate = resolve
  })
  let scheduled = false
  let inherited: { readonly closed: boolean } | undefined
  const originalOpen = DurableSessionStore.open
  const open = vi
    .spyOn(DurableSessionStore, 'open')
    .mockImplementation((directory, options) => {
      const store = originalOpen(directory, options)
      if (!scheduled) {
        scheduled = true
        setImmediate(() => {
          void gate.then(() => {
            inherited = inheritedStartup()
            recordStartup('store-open', 'after-open', 40)
            timeStartup('index-metadata', 'after-open', () => undefined)
            finishLate?.()
          })
        })
      }
      return store
    })
  const reports: Diagnostic[] = []
  try {
    const manager = await createSessionManager({
      dataDirectory: join(root, 'data'),
      providers: [],
      keeperBinary: 'unused',
      report: diagnostic => reports.push(diagnostic)
    })
    try {
      expect(scheduled).toBe(true)
      expect(adds.length).toBeGreaterThan(0)
      const timed = adds.length
      const startupReports = reports.filter(diagnostic =>
        diagnostic.message.startsWith('Startup phases ')
      )
      expect(startupReports).toHaveLength(1)
      releaseLate?.()
      await lateFinished
      expect(inherited).toEqual({ closed: true })
      expect(adds).toHaveLength(timed)
      expect(
        reports.filter(diagnostic =>
          diagnostic.message.startsWith('Startup phases ')
        )
      ).toHaveLength(1)
    } finally {
      await manager.close()
    }
  } finally {
    create.mockRestore()
    open.mockRestore()
  }
})

test('a reported startup does not collect an unreported one started with it', async () => {
  const reportedRoot = await mkdtemp(join(tmpdir(), 'hyper-startup-reported-'))
  const plainRoot = await mkdtemp(join(tmpdir(), 'hyper-startup-plain-'))
  onTestFinished(() => rm(reportedRoot, { recursive: true, force: true }))
  onTestFinished(() => rm(plainRoot, { recursive: true, force: true }))
  sessionStore(join(reportedRoot, 'data'), 'reported-session')
  sessionStore(join(plainRoot, 'data'), 'plain-session')
  const startup = await import('../../host/startup-phases.js')
  const realCreate = startup.createStartupPhases
  const sessionIds: string[] = []
  const create = vi
    .spyOn(startup, 'createStartupPhases')
    .mockImplementation(() => {
      const phases = realCreate()
      const add = phases.add.bind(phases)
      phases.add = (phase, ms, sessionId) => {
        if (sessionId !== undefined) sessionIds.push(sessionId)
        add(phase, ms, sessionId)
      }
      return phases
    })
  const reports: Diagnostic[] = []
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true)
  try {
    const reported = createSessionManager({
      dataDirectory: join(reportedRoot, 'data'),
      providers: [],
      keeperBinary: 'unused',
      report: diagnostic => reports.push(diagnostic)
    })
    const plain = createSessionManager({
      dataDirectory: join(plainRoot, 'data'),
      providers: [],
      keeperBinary: 'unused'
    })
    expect(inheritedStartup()).toBeUndefined()
    const [reportedManager, plainManager] = await Promise.all([reported, plain])
    try {
      expect(inheritedStartup()).toBeUndefined()
      expect(sessionIds).toContain('reported-session')
      expect(sessionIds).not.toContain('plain-session')
      const startupReports = reports.filter(diagnostic =>
        diagnostic.message.startsWith('Startup phases ')
      )
      expect(startupReports).toHaveLength(1)
      expect(startupReports[0]?.message).toContain('slowest=reported-session')
      expect(startupReports[0]?.message).not.toContain('plain-session')
      expect(
        stderr.mock.calls.map(call => String(call[0])).join('')
      ).not.toContain('Startup phases')
    } finally {
      await Promise.all([reportedManager.close(), plainManager.close()])
    }
  } finally {
    create.mockRestore()
    stderr.mockRestore()
  }
})

test('a configure failure does not leave startup recording on', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-startup-configure-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const provider = {
    configure() {
      throw new Error('configure failed')
    }
  } as unknown as Provider
  const reports: Diagnostic[] = []
  await expect(
    createSessionManager({
      dataDirectory: join(root, 'data'),
      providers: [provider],
      keeperBinary: 'unused',
      report: diagnostic => reports.push(diagnostic)
    })
  ).rejects.toThrow('configure failed')
  expect(inheritedStartup()).toBeUndefined()
  expect(
    reports.filter(diagnostic =>
      diagnostic.message.startsWith('Startup phases ')
    )
  ).toHaveLength(1)
})
