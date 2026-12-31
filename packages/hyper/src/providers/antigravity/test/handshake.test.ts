import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput } from '../../contract.js'
import type { Body } from '../index.js'
import { antigravity } from '../index.js'

test('launch runs `agy acp` in the folder with the vendor environment', async () => {
  const provider = antigravity({
    clientName: 'Hyper test',
    executable: process.execPath
  })
  const spec = await provider.agent.launchSpec({ ...start, mode: 'new' })
  // Unset permission is Full access, which starts agy with its skip flag.
  expect(spec.args).toEqual(['acp', '--dangerously-skip-permissions'])
  expect(spec.cwd).toBe(folder)
  expect(spec.command).toBe(process.execPath)
  expect(spec.env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
  expect(Object.keys(spec.env).some(name => name.startsWith('GEMINI_'))).toBe(
    false
  )
})

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const folder = '/tmp/antigravity-test'

/** The JSON record in the first send of a fold output. */
const sentJson = (out: readonly FoldOutput<Body>[]) => {
  const first = out.find(item => item.type === 'send')
  if (first?.type !== 'send') throw new Error('expected a send')
  return JSON.parse(Buffer.from(first.bytes).toString())
}

const start = {
  nodeBinary: process.execPath,
  folder,
  sessionId: 'live' as SessionId,
  incarnation,
  settings: { model: 'gemini-4-carbon', settings: { effort: 'medium' } },
  tools: { tools: [], hash: '' }
}

/** One `in` record holding the given frames, one per line, as the keeper writes them. */
const inEntry = (frames: readonly unknown[], seq: number) => {
  const buffer = Buffer.from(
    frames.map(frame => `${JSON.stringify(frame)}\n`).join('')
  )
  const entry: RecordEntry = {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: buffer,
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq,
      byteOffset
    })
  }
  return { entry, ctx }
}

test('a new start sends initialize, then session/new once initialize answers', () => {
  const provider = antigravity({ clientName: 'Hyper test' })
  const initial = provider.agent.fold.initial({ ...start, mode: 'new' })
  expect(initial.out.filter(item => item.type !== 'raw')).toMatchObject([
    {
      type: 'send',
      actionId: 'initialize',
      connection,
      bytes: expect.any(Buffer)
    }
  ])
  const sent = sentJson(initial.out)
  expect(sent).toMatchObject({
    jsonrpc: '2.0',
    id: 'initialize',
    method: 'initialize',
    params: { protocolVersion: 1, clientInfo: { name: 'Hyper test' } }
  })
  const reply = inEntry(
    [{ jsonrpc: '2.0', id: 'initialize', result: { protocolVersion: 1 } }],
    0
  )
  const next = provider.agent.fold.apply(initial.state, reply.entry, reply.ctx)
  expect(next.out.filter(item => item.type !== 'raw')).toMatchObject([
    { type: 'send', actionId: 'session/new' }
  ])
  const created = inEntry(
    [
      {
        jsonrpc: '2.0',
        id: 'session/new',
        result: { sessionId: 'vendor-1', models: { availableModels: [] } }
      }
    ],
    1
  )
  const setModel = provider.agent.fold.apply(
    next.state,
    created.entry,
    created.ctx
  )
  expect(setModel.out.filter(item => item.type !== 'raw')).toMatchObject([
    {
      type: 'send',
      actionId: 'session/set_model',
      bytes: expect.any(Buffer)
    }
  ])
  expect(sentJson(setModel.out)).toMatchObject({
    method: 'session/set_model',
    params: { sessionId: 'vendor-1', modelId: 'gemini-4-carbon-medium' }
  })
  // The session is ready, and the consumer is told its id, once the model is confirmed.
  const modelSet = inEntry(
    [{ jsonrpc: '2.0', id: 'session/set_model', result: {} }],
    2
  )
  const done = provider.agent.fold.apply(
    setModel.state,
    modelSet.entry,
    modelSet.ctx
  )
  expect(done.out).toContainEqual({
    type: 'vendor-session',
    resume: { vendorSessionId: 'vendor-1' }
  })
})

/** A resume of a short conversation, and both answers for a missing one, recorded live on agy 1.6.4. */
const reopened = JSON.parse(
  readFileSync(
    new URL('./fixtures/session-reopen.json', import.meta.url),
    'utf8'
  )
) as {
  'session/resume': { frames: Record<string, unknown>[]; missing: unknown }
  'session/load': { missing: unknown }
}
const offersResume = reopened['session/resume'].frames[0]

/** A saved session reopened, fed agy's replies one at a time. */
const reopen = () => {
  const provider = antigravity({ clientName: 'Hyper test' })
  let { state } = provider.agent.fold.initial({
    ...start,
    mode: 'resume',
    body: null,
    resume: { vendorSessionId: 'vendor-9' }
  })
  let seq = 0
  return (...replies: readonly unknown[]) =>
    replies.flatMap(reply => {
      const { entry, ctx } = inEntry([reply], seq++)
      const next = provider.agent.fold.apply(state, entry, ctx)
      state = next.state
      return [...next.out]
    })
}
const modelSet = { jsonrpc: '2.0', id: 'session/set_model', result: {} }
const ready = {
  type: 'vendor-session',
  resume: { vendorSessionId: 'vendor-9' }
}
const sendsOf = (out: readonly FoldOutput<Body>[]) =>
  out.flatMap(item => (item.type === 'send' ? [item.actionId] : []))

test('a reopen resumes the stored session, and nothing of the conversation is recorded again', () => {
  const feed = reopen()
  const asked = feed(offersResume)
  expect(sentJson(asked)).toMatchObject({
    id: 'session/resume',
    method: 'session/resume',
    params: { sessionId: 'vendor-9', cwd: folder, mcpServers: [] }
  })
  const out = feed(...reopened['session/resume'].frames.slice(1))
  expect(sendsOf(out)).toEqual(['session/set_model'])
  const kinds = out.flatMap(item =>
    item.type === 'raw'
      ? [
          (
            item.frame as {
              params?: { update?: { sessionUpdate?: string } }
            }
          ).params?.update?.sessionUpdate
        ]
      : []
  )
  // The reopen's own reply, and agy's command list.
  expect(kinds.filter(kind => kind !== undefined)).toEqual([
    'available_commands_update'
  ])
  expect(feed(modelSet)).toContainEqual(ready)
})

test('an agy that does not offer resume is loaded', () => {
  const feed = reopen()
  const asked = feed({ jsonrpc: '2.0', id: 'initialize', result: {} })
  expect(sentJson(asked)).toMatchObject({
    id: 'session/load',
    method: 'session/load',
    params: { sessionId: 'vendor-9', cwd: folder, mcpServers: [] }
  })
  feed({ jsonrpc: '2.0', id: 'session/load', result: {} })
  expect(feed(modelSet)).toContainEqual(ready)
})

test('a refused resume is loaded once, and only that load says the conversation is gone', () => {
  const refused = {
    jsonrpc: '2.0',
    id: 'session/resume',
    error: reopened['session/resume'].missing
  }
  const opened = reopen()
  opened(offersResume)
  const fallback = opened(refused)
  expect(sentJson(fallback)).toMatchObject({
    method: 'session/load',
    params: { sessionId: 'vendor-9', cwd: folder, mcpServers: [] }
  })
  expect(fallback.map(item => item.type)).toEqual(['raw', 'send'])
  opened({ jsonrpc: '2.0', id: 'session/load', result: {} })
  expect(opened(modelSet)).toContainEqual(ready)

  const gone = reopen()
  gone(offersResume, refused)
  const answer = gone({
    jsonrpc: '2.0',
    id: 'session/load',
    error: reopened['session/load'].missing
  })
  expect(sendsOf(answer)).toEqual([])
  expect(answer).toContainEqual(
    expect.objectContaining({
      type: 'resume-status',
      status: 'missing',
      failure: expect.objectContaining({ kind: 'conversation-missing' })
    })
  )
})

test("agy's own startup error is the failure, with its code and message", () => {
  const provider = antigravity({ clientName: 'Hyper test' })
  const { state } = provider.agent.fold.initial({ ...start, mode: 'new' })
  const refused = inEntry(
    [
      {
        jsonrpc: '2.0',
        id: 'initialize',
        error: { code: -32000, message: 'Sign-in is required.' }
      }
    ],
    0
  )
  expect(
    provider.agent.fold.apply(state, refused.entry, refused.ctx).out
  ).toContainEqual({
    type: 'problem',
    failure: {
      code: 'antigravity-startup-failed',
      message: 'Sign-in is required.',
      detail: { vendorCode: -32000 },
      kind: 'other',
      provider: 'antigravity',
      sessionId: 'live',
      vendorCode: -32000,
      raw: { code: -32000, message: 'Sign-in is required.' }
    },
    options: ['restart-agent']
  })
})

/** The session id the stand-in gave in its session/new reply. */
