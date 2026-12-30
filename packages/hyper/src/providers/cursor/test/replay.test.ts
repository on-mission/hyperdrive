import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { rawEntrySchema, writeEventSchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import { CommandInbox } from '../../../host/commands.js'
import { MemorySessionLedger } from '../../../host/ledger.js'
import { pump } from '../../../host/pump.js'
import type { Entry } from '../../../keeper/protocol.gen.js'
import type { OpId } from '../../../keeper/record.js'
import { opId } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

const fixtureNames = ['real-tool-turn'] as const

type FoldState = ReturnType<
  ReturnType<typeof cursor>['agent']['fold']['initial']
>['state']
type Observed = ReturnType<
  ReturnType<typeof cursor>['agent']['fold']['apply']
>['out'][number]

const snapshot = (state: FoldState) => ({
  turn: state.turn,
  modelId: state.modelId,
  opened: state.opened,
  agentId: state.agentId,
  steers: Object.keys(state.steers).sort(),
  pending: Object.keys(state.pending).sort(),
  context: state.context
})

const foldReplay = (
  entries: Entry[],
  start: Parameters<typeof cursor> extends never
    ? never
    : Parameters<ReturnType<typeof cursor>['agent']['fold']['initial']>[0]
) => {
  const base = cursor({ clientName: 'Hyper' })
  let state = base.agent.fold.initial(start).state
  const outputs: Observed[] = []
  for (const entry of entries) {
    if (entry.kind !== 'bytes' && entry.kind !== 'note') continue
    const result = base.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: entry.kind === 'bytes' ? entry.dir : 'note',
        seq: entry.stamp.seq,
        byteOffset
      })
    })
    state = result.state
    outputs.push(...result.out)
  }
  return { state, outputs }
}

const loadFixtureLines = (name: (typeof fixtureNames)[number]) =>
  readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .filter(line => line.length > 0)

const seedKeeper = async (
  keeper: FakeKeeper,
  name: (typeof fixtureNames)[number]
) => {
  const writer = keeper.connect()
  await writer.identify()
  const lease = await writer.acquire(1, 1)
  let writes = 0
  for (const line of loadFixtureLines(name)) {
    const row = JSON.parse(line) as {
      kind?: string
      dir?: 'in' | 'out'
      bytes?: string
      opId?: string
    }
    if (
      row.kind === 'note' &&
      row.bytes !== undefined &&
      row.opId !== undefined
    ) {
      await writer.note(lease, {
        opId: row.opId as OpId,
        bytes: Buffer.from(row.bytes, 'base64')
      })
      continue
    }
    if (row.kind !== 'bytes' || row.bytes === undefined) continue
    const raw = Buffer.from(row.bytes, 'base64')
    if (row.dir === 'in') keeper.inbound(raw.toString('utf8'))
    if (row.dir === 'out') {
      await writer.write(lease, {
        connection: stdio,
        opId: opId.send(incarnation, `fixture-${writes}`),
        bytes: raw
      })
      keeper.completeNext('written')
      writes += 1
    }
  }
  await writer.release(lease)
}

async function replayThroughPump(
  name: (typeof fixtureNames)[number],
  options?: { tools?: boolean }
) {
  const keeper = new FakeKeeper()
  await seedKeeper(keeper, name)
  const base = cursor({ clientName: 'Hyper' })
  const observed: Observed[] = []
  const agent: ReturnType<typeof cursor>['agent'] = {
    ...base.agent,
    fold: {
      ...base.agent.fold,
      apply(state, entry, context) {
        const result = base.agent.fold.apply(state, entry, context)
        observed.push(...result.out)
        return result
      }
    }
  }
  const abort = new AbortController()
  const result = pump({
    keeper: keeper.connect(),
    epoch: 2,
    agent,
    start: {
      nodeBinary: process.execPath,
      mode: 'new',
      folder: '/tmp/cursor-replay',
      sessionId: 'session-replay' as SessionId,
      incarnation,
      settings: {},
      tools: {
        hash: '',
        tools: options?.tools
          ? [
              {
                name: 'echo',
                description: 'Echo',
                inputSchema: { type: 'object' },
                schemaVersion: 1
              }
            ]
          : []
      }
    },
    signal: abort.signal,
    ledger: new MemorySessionLedger(),
    commands: new CommandInbox(),
    store: {
      replayFrom: { seq: 0, byteOffset: 0 },
      savedSeq: null,
      shownKeys: new Set(),
      finalizedItems: new Set()
    },
    effects: {
      commit: async () => {},
      openRequest: () => {},
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  abort.abort()
  expect(await result).toEqual({ ok: true })
  return observed
}

const replayEntries = async (name: (typeof fixtureNames)[number]) => {
  const keeper = new FakeKeeper()
  await seedKeeper(keeper, name)
  return keeper.record.filter(
    entry => entry.kind === 'bytes' || entry.kind === 'note'
  )
}

test.each(
  fixtureNames
)('fixture %s replays deterministically through the pump', async name => {
  const first = await replayThroughPump(name, {
    tools: true
  })
  const second = await replayThroughPump(name, {
    tools: true
  })
  expect(second).toEqual(first)
  expect(first.length).toBeGreaterThan(0)
  const starts = first.filter(output => output.type === 'turn-started')
  expect(starts.length).toBe(1)
  for (const output of first) {
    if (output.type === 'raw') {
      expect(
        rawEntrySchema.safeParse({
          formatVersion: 1,
          id: 'fixture',
          sessionId: 'fixture',
          at: 1,
          type: 'raw',
          frame: output.frame
        }).success
      ).toBe(true)
      continue
    }
    if (output.type !== 'event' && output.type !== 'final') continue
    const parsed = writeEventSchema.safeParse({
      formatVersion: 1,
      id: 'fixture',
      sessionId: 'fixture',
      at: 1,
      ...output.event
    })
    expect(
      parsed.success,
      parsed.success ? undefined : JSON.stringify(parsed.error.issues)
    ).toBe(true)
  }
  expect(
    first.some(
      output =>
        output.type === 'request-opened' && output.what.kind === 'tool-call'
    )
  ).toBe(true)
})

test.each(
  fixtureNames
)('fixture %s fold replay matches at every split point', async name => {
  const start = {
    nodeBinary: process.execPath,
    mode: 'new' as const,
    folder: '/tmp/cursor-replay',
    sessionId: 'session-replay' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }
  const entries = await replayEntries(name)
  const full = foldReplay(entries, start)
  for (let end = 1; end <= entries.length; end += 1) {
    const prefix = foldReplay(entries.slice(0, end), start)
    expect(prefix.outputs).toEqual(full.outputs.slice(0, prefix.outputs.length))
    expect(snapshot(prefix.state)).toEqual(
      snapshot(foldReplay(entries.slice(0, end), start).state)
    )
  }
  expect(snapshot(full.state).opened).toBe(true)
  expect(full.state.turn).toBe(null)
  const completed = full.outputs.filter(
    output => output.type === 'final' || output.type === 'event'
  )
  expect(
    completed.some(output => {
      const event = output.type === 'final' ? output.event : output.event
      return (
        event.type === 'text.completed' &&
        String(event['text'] ?? '')
          .toUpperCase()
          .includes('JUNIPER')
      )
    })
  ).toBe(true)
})

test('continue keeps append context until the first prompt goes out', () => {
  const fold = cursor({ clientName: 'Hyper' }).agent.fold
  const settings = {
    model: 'composer-2.5',
    folder: '/tmp/work',
    appendSystemPrompt: 'MARKER'
  }
  const started = fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/work',
    sessionId: 's1' as SessionId,
    incarnation,
    settings,
    tools: { hash: '', tools: [] }
  })
  expect(started.state.context).toBe('MARKER')
  const continued = fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/tmp/work',
    sessionId: 's1' as SessionId,
    incarnation,
    settings,
    tools: { hash: '', tools: [] },
    body: {
      agentId: 'agent-1',
      settings,
      tools: [],
      modelId: 'composer-2.5',
      context: 'MARKER'
    }
  })
  expect(continued.state.context).toBe('MARKER')
  const resumedBeforePrompt = fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/tmp/work',
    sessionId: 's1' as SessionId,
    incarnation,
    settings,
    tools: { hash: '', tools: [] },
    resume: { vendorSessionId: 'agent-1' },
    body: {
      agentId: 'agent-1',
      settings,
      tools: [],
      modelId: 'composer-2.5',
      context: 'MARKER'
    }
  })
  expect(resumedBeforePrompt.state.context).toBe('MARKER')
})
