import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { writeEventSchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import {
  type ConnectionId,
  type Incarnation,
  opId,
  type RecordEntry,
  type RequestId
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

type CapturedFrame = {
  method: string
  params: {
    item?: { id: string; status: string }
    _meta?: { callId: string; itemId: string }
  }
}

test('recorded root, overlapping root/helper and failed MCP calls project once', () => {
  const groups = JSON.parse(
    readFileSync(
      new URL('./captured-mcp-sequence.fixture', import.meta.url),
      'utf8'
    )
  ) as Array<Array<{ seq: number; connection: string; frame: CapturedFrame }>>
  const totals: {
    starts: number
    ends: number
    failed: number
    helpers: number
  } = { starts: 0, ends: 0, failed: 0, helpers: 0 }
  for (const [groupIndex, records] of groups.entries()) {
    const provider = codex({ clientName: 'Hyper' })
    const incarnation = `capture-${groupIndex}` as Incarnation
    const { state } = provider.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'continue',
      folder: '/',
      socketRoot: '/tmp/codex-test-sockets',
      settings: {},
      tools: {
        name: 'capture_app',
        hash: 'h',
        tools: [
          {
            name: 'alpha_code',
            description: 'a',
            schemaVersion: 1,
            inputSchema: { type: 'object' }
          }
        ]
      },
      sessionId: 'live' as SessionId,
      incarnation,
      body: { thread: 'thread-1', settings: {} }
    })
    const requests = new Map<
      string,
      { request: RequestId; connection: ConnectionId }
    >()
    let seq = 0
    const apply = (entry: RecordEntry) => {
      const connection = (
        'connection' in entry ? entry.connection : 'note'
      ) as ConnectionId
      const ctx: FoldContext = {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection,
          dir: entry.kind === 'bytes' ? entry.dir : 'note',
          seq: entry.stamp.seq,
          byteOffset
        })
      }
      const out = provider.agent.fold.apply(state, entry, ctx).out
      for (const item of out) {
        if (item.type !== 'event') continue
        const parsed = writeEventSchema.safeParse({
          formatVersion: 1,
          id: `event-${seq}`,
          sessionId: 'session',
          at: 1,
          ...item.event
        })
        expect(
          parsed.success,
          parsed.success ? '' : JSON.stringify(parsed.error.issues)
        ).toBe(true)
        if (item.event.type === 'tool.started') {
          totals.starts++
          if (item.event['helperId']) totals.helpers++
        }
        if (item.event.type === 'tool.completed') {
          totals.ends++
          if (item.event['status'] === 'failed') totals.failed++
        }
      }
      return out
    }
    const stamp = () => ({
      seq: ++seq,
      wallMs: seq,
      monoMs: seq,
      formatVersion: 1
    })
    for (const record of records) {
      const f = record.frame
      const native = f.method === 'item/completed' ? f.params.item : null
      if (native) {
        const pending = requests.get(native.id)
        if (pending) {
          const encoded = provider.agent.driver.encode(
            state,
            {
              type: 'tool-result',
              request: pending.request,
              result: {
                text:
                  native.status === 'failed' ? 'fixture failure' : 'ALPHA_OK',
                failed: native.status === 'failed'
              }
            },
            pending.request
          )
          if (!Array.isArray(encoded)) throw Error('reply refused')
          const attempt = stamp()
          const operation = opId.command(incarnation, pending.request, 0)
          apply({
            kind: 'bytes',
            dir: 'out',
            connection: pending.connection,
            opId: operation,
            bytes: encoded[0]!.bytes,
            stamp: attempt
          })
          apply({
            kind: 'write-outcome',
            opId: operation,
            attemptSeq: attempt.seq,
            outcome: 'written',
            stamp: stamp()
          })
        }
      }
      const connection = record.connection as ConnectionId
      const out = apply({
        kind: 'bytes',
        dir: 'in',
        connection,
        opId: null,
        bytes: Buffer.from(JSON.stringify(f) + '\n'),
        stamp: stamp()
      })
      if (f.method === 'tools/call') {
        const opened = out.find(x => x.type === 'request-opened')
        if (opened?.type !== 'request-opened')
          throw Error('missing socket request')
        const meta = f.params._meta
        if (!meta) throw Error('missing metadata')
        requests.set(meta.callId, {
          request: opened.request,
          connection
        })
        expect(meta.callId).not.toBe(meta.itemId)
      }
    }
  }
  expect(totals).toEqual({ starts: 4, ends: 4, failed: 1, helpers: 1 })
})
