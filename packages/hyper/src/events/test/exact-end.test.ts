import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { expect, onTestFinished, test } from 'vitest'
import { DurableSessionStore } from '../../host/session-store.js'
import type { RecordEntry } from '../../keeper/record.js'
import { createSessionManager } from '../../manager/public.js'
import type { SessionManager } from '../../manager/types.js'
import { codex } from '../../providers/codex/index.js'
import type { AnyProvider as Provider } from '../../providers/contract.js'
import { incarnation, sessionId, stdio } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import type { SharedEntry } from '../schema.js'

const session = { sessionId }

const historyFixture = async (provider: Provider) => {
  const directory = mkdtempSync(join(tmpdir(), 'hyper-exact-end-'))
  const store = DurableSessionStore.create(
    join(directory, 'sessions', sessionId),
    {
      ...fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] }),
      providerId: provider.id
    }
  )
  store.markStopped()
  onTestFinished(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const manager = await createSessionManager({
    dataDirectory: directory,
    keeperBinary: join(directory, 'unused-keeper'),
    providers: [provider]
  })
  onTestFinished(() => manager.close())
  return { manager, store }
}

const read = async (manager: SessionManager, after: string | null) => {
  const entries: SharedEntry[] = []
  await manager.read({ ...session, after, raw: true }, entry => {
    entries.push(entry)
  })
  return entries
}

const subscribe = async (manager: SessionManager, after: string | null) => {
  const ids: string[] = []
  const stop = await manager.subscribe(
    { ...session, after, raw: true },
    entry => {
      ids.push(entry.id)
    }
  )
  await setImmediate()
  stop()
  return ids
}

test('the exact-end recipe follows the recorded Codex helper output', async () => {
  const frames = JSON.parse(
    readFileSync(
      new URL(
        '../../providers/codex/test/fixtures/helper-0.177.4.json',
        import.meta.url
      ),
      'utf8'
    )
  ) as Array<{
    method: string
    params: { item?: { type?: string }; threadId?: string; turnId?: string }
  }>
  const collab = frames.find(
    frame => frame.params.item?.type === 'collabAgentToolCall'
  )
  if (!collab?.params.threadId || !collab.params.turnId)
    throw new Error('Missing root in helper recording')
  const root = collab.params.threadId
  const turn = collab.params.turnId
  const bundle = codex({ clientName: 'Hyper' })
  let state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId,
    incarnation,
    body: { thread: root, settings: {} }
  }).state
  const { manager, store } = await historyFixture(bundle)
  let active: string | null = null
  let helperOutput = false
  let helperStarted = false
  let helperCompleted = false
  const helperId = frames.find(
    frame => frame.method === 'thread/tokenUsage/updated'
  )?.params.threadId
  if (!helperId) throw new Error('Missing helper in recording')
  const all = [
    {
      method: 'turn/started',
      params: { threadId: root, turn: { id: turn } }
    },
    ...frames,
    {
      method: 'item/started',
      params: {
        threadId: root,
        turnId: turn,
        item: {
          type: 'collabAgentToolCall',
          id: 'spawn',
          tool: 'spawnAgent',
          status: 'inProgress',
          receiverThreadIds: [helperId],
          prompt: 'Say hi'
        }
      }
    },
    {
      method: 'item/completed',
      params: {
        threadId: root,
        turnId: turn,
        item: {
          type: 'collabAgentToolCall',
          id: 'close',
          tool: 'closeAgent',
          status: 'completed',
          receiverThreadIds: [helperId]
        }
      }
    }
  ]
  for (const [index, frame] of all.entries()) {
    const seq = index + 1
    const entry: RecordEntry = {
      kind: 'bytes',
      dir: 'in',
      connection: stdio,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const result = bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq,
        byteOffset
      })
    })
    state = result.state
    for (const output of result.out) {
      if (
        output.type === 'turn-started' &&
        output.helper !== true &&
        output.attributionOnly !== true
      )
        active = output.turnId
      if (output.type === 'turn-ended' && output.turnId === active)
        active = null
      if (output.type === 'event' && output.event.type === 'helper.started')
        helperStarted = true
      if (output.type === 'event' && output.event.type === 'helper.completed')
        helperCompleted = true
      if (
        (output.type === 'event' || output.type === 'final') &&
        'helperId' in output.event &&
        output.event['helperId'] != null
      )
        helperOutput = true
    }
    await store.commit({
      savedSeq: seq,
      activeTurnId: active,
      resume: undefined,
      ends: [],
      starts: result.out.flatMap(item =>
        item.type === 'turn-started' && item.helper !== true
          ? [{ turnId: item.turnId }]
          : []
      ),
      display: result.out.flatMap(item =>
        item.type === 'event' || item.type === 'final'
          ? [
              {
                type: 'event' as const,
                key: item.key,
                event: { ...item.event, at: seq }
              }
            ]
          : []
      ),
      raw: result.out.flatMap(item =>
        item.type === 'raw'
          ? [
              {
                type: 'raw' as const,
                key: item.key,
                frame: item.frame,
                at: seq
              }
            ]
          : []
      )
    })
    const { lastEntryId } = await manager.getSession(session)
    if (lastEntryId === undefined)
      throw new Error('The session view is unreadable.')
    const full = await read(manager, null)
    const anchor = full.findLastIndex(entry => entry.id === lastEntryId)
    if (lastEntryId !== null) expect(anchor).toBeGreaterThanOrEqual(0)
    const suffix = await read(manager, lastEntryId)
    const expected = full.slice(anchor + 1)
    expect(suffix.map(({ seq: _, ...entry }) => entry)).toEqual(
      expected.map(({ seq: _, ...entry }) => entry)
    )
    expect(suffix.every(({ seq }) => Number.isSafeInteger(seq))).toBe(true)
    expect(suffix.map(({ seq }) => seq)).toEqual(expected.map(({ seq }) => seq))
    const exact = suffix.at(-1)?.id ?? lastEntryId
    expect(exact).toBe(full.at(-1)?.id ?? null)
    expect(await subscribe(manager, exact)).toEqual([])
  }
  expect(helperOutput).toBe(true)
  expect(helperStarted).toBe(true)
  expect(helperCompleted).toBe(true)
}, 30000)
