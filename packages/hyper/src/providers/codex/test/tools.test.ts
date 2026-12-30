import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

const incarnation = 'fixture-incarnation' as Incarnation
const connection = 'stdio#0' as ConnectionId

test('recorded dynamic call retains its typed id and encodes the host outcome', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    socketRoot: '/tmp/codex-test-sockets',
    settings: {
      folder: '/tmp',
      model: 'fixture',
      settings: { permission: 'supervised' }
    },
    tools: {
      tools: [
        {
          name: 'fixture_ping',
          schemaVersion: 1,
          description: 'Returns pong.',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
          }
        }
      ],
      hash: 'fixture'
    }
  })
  const file = readFileSync(
    new URL('./fixtures/05-dynamic-tool-wait.jsonl', import.meta.url),
    'utf8'
  )
    .trim()
    .split('\n')
  let seq = 0
  let calls = 0
  let declarations = 0
  for (const row of file.map(
    line =>
      JSON.parse(line) as { kind?: string; dir?: 'in' | 'out'; bytes?: string }
  )) {
    if (
      row.kind !== 'bytes' ||
      row.dir === undefined ||
      row.bytes === undefined
    )
      continue
    const entry: RecordEntry = {
      kind: 'bytes',
      dir: row.dir,
      connection,
      opId: null,
      bytes: Buffer.from(row.bytes, 'base64'),
      stamp: { seq, formatVersion: 1, wallMs: seq, monoMs: seq }
    }
    const ctx: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: row.dir!,
        seq,
        byteOffset
      })
    }
    const result = provider.agent.fold.apply(state, entry, ctx)
    const outputs = [...result.out]
    if (
      outputs.some(
        x => x.type === 'send' && x.actionId === 'hyper/live-tools-config'
      )
    ) {
      for (const reply of [
        { id: 'hyper/live-tools-config', result: { config: {} } },
        {
          id: 'hyper/live-tools-feature/0',
          result: { data: [], nextCursor: null }
        }
      ])
        outputs.push(
          ...provider.agent.fold.apply(
            state,
            {
              ...entry,
              dir: 'in',
              bytes: Buffer.from(`${JSON.stringify(reply)}\n`)
            },
            ctx
          ).out
        )
    }
    for (const output of outputs) {
      if (output.type === 'send' && output.actionId === 'thread') {
        declarations += 1
        const frame = JSON.parse(Buffer.from(output.bytes).toString())
        expect(frame.params.dynamicTools).toBeUndefined()
        // No tool here says permission: 'allow', so Codex decides for all.
        expect(
          frame.params.config['mcp_servers.hyper_host_tools']
        ).not.toHaveProperty('default_tools_approval_mode')
        expect(
          frame.params.config['mcp_servers.hyper_host_tools']
        ).not.toHaveProperty('tools')
      }
      if (output.type !== 'request-opened' || output.what.kind !== 'tool-call')
        continue
      calls += 1
      expect(output.what.tool).toBe('fixture_ping')
      expect(output.what.input).toEqual({})
      const encoded = provider.agent.driver.encode(
        state,
        {
          type: 'tool-result',
          request: output.request,
          result: { text: 'pong', failed: false }
        },
        output.request
      )
      if (!Array.isArray(encoded)) throw new Error('tool result refused')
      expect(JSON.parse(Buffer.from(encoded[0]!.bytes).toString())).toEqual({
        id: 0,
        result: {
          success: true,
          contentItems: [{ type: 'inputText', text: 'pong' }]
        }
      })
    }
    seq += 1
  }
  expect(declarations).toBe(1)
  expect(calls).toBe(1)
})
