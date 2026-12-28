import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test } from 'vitest'
import { createSessionManager } from '../../../index.js'
import { antigravity } from '../index.js'

/**
 * The public events of four scenarios, driven through the session manager
 * against the stand-in agy (scripted frames, not a model). Each scenario's
 * expected events are written out here; file and folder names are reduced to
 * their base names so the expectations hold in any checkout.
 */

const standIn = fileURLToPath(new URL('./stand-in-agy.cjs', import.meta.url))
const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

const executable = (dir: string): string => {
  const path = join(dir, 'agy')
  writeFileSync(
    path,
    `#!/bin/sh\nexec '${process.execPath}' '${standIn}' "$@"\n`
  )
  chmodSync(path, 0o755)
  return path
}

type Entry = Record<string, unknown>

/** A field of an entry, read as the type this test expects. */
const field = <T>(entry: Entry, key: string): T => entry[key] as T

/** A path reduced to its file name, so two folders compare equal. */
const fileOf = (value: unknown): unknown =>
  typeof value === 'string' && value.includes('/') ? basename(value) : value

/** A public event, reduced to what it says. Input and ids are not compared. */
const normal = (entry: Entry): Record<string, unknown> => {
  const type = field<string>(entry, 'type')
  switch (type) {
    case 'text.delta':
    case 'text.completed':
    case 'reasoning.delta':
    case 'reasoning.completed':
      return { type, text: field(entry, 'text') }
    case 'tool.output':
      return { type, text: field(entry, 'text') }
    case 'turn.completed':
      return { type, outcome: field(entry, 'outcome') }
    case 'usage':
      return {
        type,
        tokens: field(entry, 'tokens'),
        context: field(entry, 'context')
      }
    case 'tool.started':
      return {
        type,
        name: field(entry, 'name'),
        kind: field(entry, 'kind'),
        subject: fileOf(field(entry, 'subject'))
      }
    case 'tool.completed': {
      const changes = field<
        { path: string; kind: string; after?: string }[] | undefined
      >(entry, 'changes')
      return {
        type,
        status: field(entry, 'status'),
        output: field(entry, 'output'),
        changes: changes?.map(change => ({
          file: basename(change.path),
          kind: change.kind,
          after: change.after
        }))
      }
    }
    case 'approval.requested': {
      const choices = field<{ effect: string; scope: string }[]>(
        entry,
        'choices'
      )
      return {
        type,
        choices: choices.map(choice => ({
          effect: choice.effect,
          scope: choice.scope
        })),
        subject: fileOf(JSON.stringify(field(entry, 'subject')))
      }
    }
    default:
      return { type }
  }
}

/** The provider's own public events; the manager's bookkeeping is left out. */
const providerTypes = new Set([
  'text.delta',
  'text.completed',
  'reasoning.delta',
  'reasoning.completed',
  'tool.started',
  'tool.output',
  'tool.completed',
  'approval.requested',
  'usage',
  'turn.completed'
])

type Manager = {
  startSession: (input: object) => Promise<{ sessionId: string }>
  subscribe: (
    input: object,
    listener: (entry: Entry) => void
  ) => Promise<() => void>
  answerApproval: (input: object) => Promise<unknown>
  stop: (input: object) => Promise<unknown>
  close: () => Promise<void>
}

type Scenario = {
  name: string
  text: string
  act?: 'approve' | 'stop'
  expected: Record<string, unknown>[]
}

const scenarios: Scenario[] = [
  {
    name: 'reply',
    text: 'Reply with only MAPLE.',
    expected: [
      { type: 'text.delta', text: 'MAP' },
      { type: 'text.delta', text: 'LE' },
      { type: 'text.completed', text: 'MAPLE' },
      {
        type: 'usage',
        tokens: {
          input: 1000,
          cachedRead: 0,
          cacheCreation: 0,
          output: 20,
          reasoning: 0,
          total: 1020
        },
        context: { used: 1200, limit: 200000 }
      },
      { type: 'turn.completed', outcome: 'completed' }
    ]
  },
  {
    name: 'file and shell',
    text: 'Use your file editing tool to create note.txt containing exactly JUNIPER. Then use a shell tool to run cat note.txt.',
    expected: [
      {
        type: 'tool.started',
        name: 'write_file',
        kind: 'file-change',
        subject: 'note.txt'
      },
      {
        type: 'tool.completed',
        status: 'completed',
        output: '',
        changes: [{ file: 'note.txt', kind: 'add', after: 'JUNIPER\n' }]
      },
      {
        type: 'tool.started',
        name: 'run_command',
        kind: 'command',
        subject: 'cat note.txt'
      },
      { type: 'tool.completed', status: 'completed', output: 'JUNIPER\n' },
      {
        type: 'text.delta',
        text: 'stand-in reply to: Use your file editing tool to create note.txt con'
      },
      {
        type: 'text.delta',
        text: 'taining exactly JUNIPER. Then use a shell tool to run cat note.txt.'
      },
      {
        type: 'text.completed',
        text: 'stand-in reply to: Use your file editing tool to create note.txt containing exactly JUNIPER. Then use a shell tool to run cat note.txt.'
      },
      {
        type: 'usage',
        tokens: {
          input: 1000,
          cachedRead: 0,
          cacheCreation: 0,
          output: 20,
          reasoning: 0,
          total: 1020
        },
        context: { used: 1200, limit: 200000 }
      },
      { type: 'turn.completed', outcome: 'completed' }
    ]
  },
  {
    name: 'approval',
    text: 'PERMISSION please',
    act: 'approve',
    expected: [
      {
        type: 'approval.requested',
        choices: [
          { effect: 'approve', scope: 'once' },
          { effect: 'decline', scope: 'once' }
        ],
        subject: '{"kind":"command","command":"echo stand-in"}'
      },
      { type: 'text.delta', text: 'permitted: PER' },
      { type: 'text.delta', text: 'MISSION please' },
      { type: 'text.completed', text: 'permitted: PERMISSION please' },
      {
        type: 'usage',
        tokens: {
          input: 1000,
          cachedRead: 0,
          cacheCreation: 0,
          output: 20,
          reasoning: 0,
          total: 1020
        },
        context: { used: 1200, limit: 200000 }
      },
      { type: 'turn.completed', outcome: 'completed' }
    ]
  },
  {
    name: 'stop',
    text: 'Run exactly one foreground shell command: sleep 4; echo DONE-W. Then reply with only FINISHED.',
    act: 'stop',
    expected: [
      {
        type: 'tool.started',
        name: 'run_command',
        kind: 'command',
        subject: 'sleep 4; echo DONE-W'
      },
      { type: 'tool.completed', status: 'stopped', output: '' },
      {
        type: 'usage',
        tokens: {
          input: 1000,
          cachedRead: 0,
          cacheCreation: 0,
          output: 20,
          reasoning: 0,
          total: 1020
        },
        context: { used: 1200, limit: 200000 }
      },
      { type: 'turn.completed', outcome: 'stopped' }
    ]
  }
]

/** Runs one scenario through the manager and returns its public events, reduced. */
const run = async (scenario: Scenario): Promise<Record<string, unknown>[]> => {
  const dir = mkdtempSync(join(tmpdir(), 'cmp-'))
  const manager = (await createSessionManager({
    dataDirectory: join(dir, 'data'),
    providers: [
      antigravity({ clientName: 'Hyper compare', executable: executable(dir) })
    ],
    keeperBinary: keeper!
  })) as unknown as Manager
  try {
    const { sessionId } = await manager.startSession({
      provider: 'antigravity',
      folder: dir,
      model: 'gemini-4-carbon',
      settings: { effort: 'medium' },
      commandId: 'first',
      text: scenario.text
    })
    const entries: Entry[] = []
    let acted = false
    const finished = Promise.withResolvers<void>()
    const unsubscribe = await manager.subscribe(
      { sessionId, after: null },
      entry => {
        entries.push(entry)
        if (
          !acted &&
          scenario.act === 'approve' &&
          field<string>(entry, 'type') === 'approval.requested'
        ) {
          acted = true
          const choice = field<{ id: string; effect: string; scope: string }[]>(
            entry,
            'choices'
          ).find(item => item.effect === 'approve' && item.scope === 'once')
          void manager.answerApproval({
            sessionId,
            approvalId: field(entry, 'approvalId'),
            choiceId: choice?.id,
            commandId: 'answer'
          })
        }
        if (
          !acted &&
          scenario.act === 'stop' &&
          field<string>(entry, 'type') === 'tool.started'
        ) {
          acted = true
          void manager.stop({ sessionId, commandId: 'stop' })
        }
        if (field<string>(entry, 'type') === 'turn.completed')
          finished.resolve()
      }
    )
    await finished.promise
    unsubscribe()
    return entries
      .filter(entry => providerTypes.has(field<string>(entry, 'type')))
      .map(normal)
  } finally {
    await manager.close()
  }
}

for (const scenario of scenarios)
  it(`public events: ${scenario.name}`, async () => {
    expect(await run(scenario)).toEqual(scenario.expected)
  }, 120_000)
