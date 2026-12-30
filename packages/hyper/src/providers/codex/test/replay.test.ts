import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { rawEntrySchema, writeEventSchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import { CommandInbox } from '../../../host/commands.js'
import { MemorySessionLedger } from '../../../host/ledger.js'
import { pump } from '../../../host/pump.js'
import { opId } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { codex } from '../index.js'

const names = [
  '01-new-thread',
  '02-command-approval',
  '03-interrupt',
  '04-native-resume',
  '05-dynamic-tool-wait',
  '06-natural-coalesced-read'
]
async function replay(name: string) {
  const keeper = new FakeKeeper()
  const lines = readFileSync(
    new URL(`./fixtures/${name}.jsonl`, import.meta.url),
    'utf8'
  )
    .trim()
    .split('\n')
  const resumeId =
    name === '04-native-resume'
      ? lines
          .map(
            line =>
              JSON.parse(line) as {
                kind?: string
                dir?: string
                bytes?: string
              }
          )
          .filter(
            row =>
              row.kind === 'bytes' &&
              row.dir === 'out' &&
              row.bytes !== undefined
          )
          .map(
            row =>
              JSON.parse(Buffer.from(row.bytes!, 'base64').toString()) as {
                method?: string
                params?: { threadId?: string }
              }
          )
          .find(frame => frame.method === 'thread/resume')?.params?.threadId
      : undefined
  if (name === '04-native-resume' && resumeId === undefined)
    throw new Error('fixture has no resume id')
  const writer = keeper.connect()
  await writer.identify()
  const lease = await writer.acquire(1, 1)
  let writes = 0
  for (const line of lines) {
    const row = JSON.parse(line) as {
      kind?: string
      dir?: string
      bytes?: string
    }
    if (row.kind !== 'bytes' || row.bytes === undefined) continue
    const raw = Buffer.from(row.bytes, 'base64')
    if (row.dir === 'in') keeper.inbound(raw.toString('utf8'))
    if (row.dir === 'out') {
      const frame = JSON.parse(raw.toString('utf8')) as { method?: string }
      const action =
        frame.method === 'initialize'
          ? 'initialize'
          : frame.method === 'initialized'
            ? 'initialized'
            : frame.method === 'thread/start' ||
                frame.method === 'thread/resume'
              ? 'thread'
              : `fixture-${writes}`
      await writer.write(lease, {
        connection: stdio,
        opId: opId.send(incarnation, action),
        bytes: raw
      })
      keeper.completeNext('written')
      writes += 1
    }
  }
  await writer.release(lease)
  const base = codex({ clientName: 'Hyper' })
  const observed: Array<
    ReturnType<typeof base.agent.fold.apply>['out'][number]
  > = []
  const agent: ReturnType<typeof codex>['agent'] = {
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
    store: {
      replayFrom: { seq: 0, byteOffset: 0 },
      savedSeq: null,
      shownKeys: new Set(),
      finalizedItems: new Set()
    },
    keeper: keeper.connect(),
    epoch: 2,
    agent,
    start:
      name === '06-natural-coalesced-read'
        ? {
            nodeBinary: process.execPath,
            mode: 'continue',
            folder: '/',
            settings: {},
            tools: { hash: '', tools: [] },
            sessionId: 'live' as SessionId,
            incarnation,
            body: { thread: null, settings: {} }
          }
        : name === '04-native-resume'
          ? {
              nodeBinary: process.execPath,
              mode: 'resume',
              folder: '/',
              sessionId: 'live' as SessionId,
              incarnation,
              settings: {},
              tools: { tools: [], hash: '' },
              resume: { vendorSessionId: resumeId! },
              body: null
            }
          : {
              nodeBinary: process.execPath,
              mode: 'new',
              folder: '/',
              sessionId: 'live' as SessionId,
              incarnation,
              settings: {},
              socketRoot: '/tmp/codex-test-sockets',
              tools:
                name === '05-dynamic-tool-wait'
                  ? {
                      tools: [
                        {
                          name: 'fixture_ping',
                          schemaVersion: 1,
                          description: 'fixture',
                          inputSchema: { type: 'object' }
                        }
                      ],
                      hash: ''
                    }
                  : { tools: [], hash: '' }
            },
    signal: abort.signal,
    ledger: new MemorySessionLedger(),
    commands: new CommandInbox(),
    effects: {
      commit: async () => {},
      openRequest: () => {},
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  await new Promise(resolve => setTimeout(resolve, 30))
  abort.abort()
  expect(await result).toEqual({ ok: true })
  return observed
}
test.each(
  names
)('fixture %s replays deterministically through the pump', async name => {
  const a = await replay(name)
  expect(await replay(name)).toEqual(a)
  expect(a.length).toBeGreaterThan(0)
  const chunks = readFileSync(
    new URL(`./fixtures/${name}.jsonl`, import.meta.url),
    'utf8'
  )
    .trim()
    .split('\n')
    .map(
      line =>
        JSON.parse(line) as { kind?: string; dir?: string; bytes?: string }
    )
    .filter(
      row => row.kind === 'bytes' && row.dir === 'in' && row.bytes !== undefined
    )
    .map(row => Buffer.from(row.bytes!, 'base64'))
  const lines = Buffer.concat(chunks)
    .toString('utf8')
    .split('\n')
    .filter(line => line.trim().length > 0)
  const expected = lines.map(line => {
    try {
      return JSON.parse(line)
    } catch {
      return line
    }
  })
  const raw = a.filter(x => x.type === 'raw')
  expect(raw.map(x => x.frame)).toEqual(expected)
  expect(new Set(raw.map(x => x.key)).size).toBe(raw.length)

  for (const output of a) {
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
  if (name === '04-native-resume')
    expect(
      a.some(x => x.type === 'resume-status' && x.status === 'confirmed')
    ).toBe(true)
  if (name === '02-command-approval')
    expect(
      a.some(x => x.type === 'request-opened' && x.what.kind === 'approval')
    ).toBe(true)
  if (name === '05-dynamic-tool-wait') {
    const opened = a.find(
      x => x.type === 'request-opened' && x.what.kind === 'tool-call'
    ) as { request: string }
    expect(opened).toBeDefined()
    expect(
      a.some(
        x =>
          x.type === 'request-closed' &&
          x.request === opened.request &&
          x.how === 'turn-ended'
      )
    ).toBe(true)
  }
  if (name !== '06-natural-coalesced-read') {
    const starts = a.filter(x => x.type === 'turn-started') as {
      turnId: string
    }[]
    const ends = a.filter(x => x.type === 'turn-ended') as {
      turnId: string
    }[]
    expect(starts.length).toBeGreaterThan(0)
    for (const end of ends)
      expect(starts.some(start => start.turnId === end.turnId)).toBe(true)
  }
})
