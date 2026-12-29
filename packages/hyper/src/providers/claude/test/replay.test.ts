import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { writeEventSchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import { CommandInbox } from '../../../host/commands.js'
import { MemorySessionLedger } from '../../../host/ledger.js'
import { pump } from '../../../host/pump.js'
import { opId } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

async function replay(name = 'permission-cancel') {
  const fixture = JSON.parse(
    readFileSync(
      new URL(`./fixtures/projection/${name}.json`, import.meta.url),
      'utf8'
    )
  ) as { frames: unknown[] }
  const keeper = new FakeKeeper()
  const writer = keeper.connect()
  await writer.identify()
  const lease = await writer.acquire(1, 1)
  const prompt = {
    kind: 'input',
    message: {
      type: 'user',
      uuid: 'turn-1',
      session_id: '',
      message: { role: 'user', content: 'say hi' },
      parent_tool_use_id: null
    }
  }
  await writer.write(lease, {
    connection: stdio,
    opId: opId.send(incarnation, 'fixture-prompt'),
    bytes: Buffer.from(`${JSON.stringify(prompt)}\n`)
  })
  keeper.completeNext('written')
  for (const frame of fixture.frames)
    keeper.inbound(`${JSON.stringify(frame)}\n`)
  await writer.release(lease)
  const base = claude({ clientName: 'Hyper' })
  const seen: ReturnType<typeof base.agent.fold.apply>['out'][number][] = []
  const committed: Extract<
    ReturnType<typeof base.agent.fold.apply>['out'][number],
    { type: 'event' | 'final' }
  >[] = []
  const reopened: unknown[] = []
  const agent: ReturnType<typeof claude>['agent'] = {
    ...base.agent,
    fold: {
      ...base.agent.fold,
      apply(state, entry, context) {
        const result = base.agent.fold.apply(state, entry, context)
        seen.push(...result.out)
        return result
      }
    }
  }
  const abort = new AbortController()
  const run = pump({
    keeper: keeper.connect(),
    epoch: 2,
    agent,
    start: {
      nodeBinary: process.execPath,
      mode: 'new',
      folder: '/',
      sessionId: 'session-1' as SessionId,
      incarnation,
      settings: {},
      tools: {
        tools:
          name === 'host-tool' || name === 'background-helper'
            ? [
                {
                  name: 'echo',
                  description: 'Echo',
                  inputSchema: { type: 'object' },
                  schemaVersion: 1
                }
              ]
            : [],
        hash: ''
      }
    },
    store: {
      replayFrom: { seq: 0, byteOffset: 0 },
      savedSeq: null,
      shownKeys: new Set(),
      finalizedItems: new Set()
    },
    signal: abort.signal,
    ledger: new MemorySessionLedger(),
    commands: new CommandInbox(),
    effects: {
      commit: async batch => {
        committed.push(...batch.display)
      },
      openRequest: request => {
        reopened.push(request)
      },
      closeRequest: () => {},
      unknownWrite: () => {}
    }
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  abort.abort()
  expect(await run).toEqual({ ok: true })
  if (name === 'permission-cancel') expect(reopened).toEqual([])
  if (name === 'stream-block-index') {
    expect(
      committed
        .filter(item => item.type === 'final')
        .map(item => item.event.type)
    ).toEqual(['reasoning.completed', 'text.completed'])
  }
  return seen
}

test('replays captured permission and cancellation twice through the pump', async () => {
  const seen = await replay()
  expect(await replay()).toEqual(seen)
  const approval = seen.find(
    output =>
      output.type === 'request-opened' && output.what.kind === 'approval'
  )
  if (approval?.type !== 'request-opened' || approval.what.kind !== 'approval')
    throw new Error('approval missing')
  expect(seen).toContainEqual({
    type: 'request-closed',
    request: approval.request,
    how: 'cancelled'
  })
  expect(seen).toContainEqual({
    type: 'reply-disposition',
    request: approval.request,
    status: 'late'
  })
  for (const output of seen)
    if (output.type === 'event' || output.type === 'final')
      writeEventSchema.parse({
        formatVersion: 1,
        id: 'event',
        sessionId: 'session',
        at: 1,
        ...output.event
      })
  writeEventSchema.parse({
    formatVersion: 1,
    id: 'event',
    sessionId: 'session',
    at: 1,
    ...(approval.what.subject as object)
  })
})

test('replays an SDK MCP host tool with its helper and stable callback identity', async () => {
  const seen = await replay('host-tool')
  expect(await replay('host-tool')).toEqual(seen)
  const opened = seen.find(
    output =>
      output.type === 'request-opened' && output.what.kind === 'tool-call'
  )
  if (opened?.type !== 'request-opened' || opened.what.kind !== 'tool-call')
    throw new Error('tool missing')
  expect(opened.what).toMatchObject({
    callId: 'tool-1',
    tool: 'echo',
    input: { text: 'hi' },
    origin: { turnId: 'turn-1', helperId: 'helper-1' }
  })
  expect(seen).toContainEqual({
    type: 'reply-disposition',
    request: opened.request,
    status: 'accepted'
  })
})

test('replays a question and a completed plan snapshot', async () => {
  const seen = await replay('question-plan')
  expect(await replay('question-plan')).toEqual(seen)
  const question = seen.find(
    output =>
      output.type === 'request-opened' && output.what.kind === 'question'
  )
  if (question?.type !== 'request-opened' || question.what.kind !== 'question')
    throw new Error('question missing')
  expect(question.what.question).toMatchObject({
    type: 'question',
    questions: [
      {
        id: '1',
        text: 'Which color?',
        options: [{ label: 'Blue' }, { label: 'Red' }],
        multiSelect: false,
        allowsText: true
      }
    ]
  })
  const plan = seen.find(
    output => output.type === 'event' && output.event.type === 'plan'
  )
  if (plan?.type !== 'event') throw new Error('plan missing')
  expect(plan.event).toMatchObject({
    state: 'snapshot',
    planId: 'hyper:todos:root:session-1',
    steps: [{ text: 'Check the plan', status: 'pending' }]
  })
  for (const event of [question.what.question, plan.event])
    writeEventSchema.parse({
      formatVersion: 1,
      id: 'event',
      sessionId: 'session-1',
      at: 1,
      ...(event as object)
    })
})

test('every captured worker frame is emitted raw exactly once, unchanged and stable on replay', async () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL('./fixtures/projection/stream-block-index.json', import.meta.url),
      'utf8'
    )
  ) as { frames: unknown[] }
  const first = await replay('stream-block-index')
  const second = await replay('stream-block-index')
  const raw = first.filter(output => output.type === 'raw')
  const rawAgain = second.filter(output => output.type === 'raw')
  expect(raw.map(output => output.frame)).toEqual(fixture.frames)
  expect(raw[0]?.label).toBe('stream_event')
  expect(raw).toEqual(rawAgain)
  expect(new Set(raw.map(output => output.key)).size).toBe(
    fixture.frames.length
  )
  expect(
    first.some(output => output.type === 'event' || output.type === 'final')
  ).toBe(true)
  const firstRaw = first.findIndex(item => item.type === 'raw')
  expect(
    first
      .slice(firstRaw + 1)
      .some(item => item.type === 'event' || item.type === 'final')
  ).toBe(true)
})

test('keeps text and reasoning final identities distinct for captured per-block SDK messages', async () => {
  const seen = await replay('stream-block-index')
  expect(await replay('stream-block-index')).toEqual(seen)
  const finals = seen.filter(output => output.type === 'final')
  expect(finals.map(final => final.event.type)).toEqual([
    'reasoning.completed',
    'text.completed'
  ])
  expect(finals[0]?.vendorItemId).not.toBe(finals[1]?.vendorItemId)
  for (const final of finals) {
    const text = seen
      .filter(
        output =>
          output.type === 'event' &&
          output.event['itemId'] === final.vendorItemId &&
          (output.event.type === 'text.delta' ||
            output.event.type === 'reasoning.delta')
      )
      .map(output => (output.type === 'event' ? output.event['text'] : ''))
      .join('')
    expect(text).toBe(final.event['text'])
    writeEventSchema.parse({
      formatVersion: 1,
      id: 'event',
      sessionId: 'session',
      at: 1,
      ...final.event
    })
  }
})
