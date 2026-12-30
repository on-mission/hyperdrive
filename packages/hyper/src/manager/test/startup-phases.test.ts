import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { DurableSessionStore } from '../../host/session-store.js'
import {
  createStartupPhases,
  recordStartup,
  startupPhaseNames,
  withStartupPhases
} from '../../host/startup-phases.js'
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

test('startup phases sum per session and name the slowest', () => {
  const phases = createStartupPhases()
  phases.add('store-open', 2, 'slow')
  phases.add('store-open', 2, 'slow')
  phases.add('store-open', 3, 'fast')
  phases.add('folder-lease', 4)
  phases.add('keeper-reattach', 5, 'first')
  phases.add('keeper-reattach', 5, 'second')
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
  expect(clause(message, 'keeper-reattach')).toBe(
    'keeper-reattach totalMs=10.0 maxMs=5.0 slowest=first'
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
    expect(message).toContain('wallMs=')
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
