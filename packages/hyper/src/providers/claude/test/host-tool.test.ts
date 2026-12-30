import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'
import { claudeLaunch } from '../launch.js'
import { required } from './required.js'

test('an unknown host-tool outcome is returned as an MCP error without re-execution', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const { state } = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: {
      hash: '',
      tools: [
        {
          name: 'echo',
          description: 'Echo',
          inputSchema: { type: 'object' },
          schemaVersion: 1
        }
      ]
    }
  })
  state.turn = 'turn-1'
  state.toolNames['tool-id'] = 'mcp__hyper__echo'
  const keeper = new FakeKeeper()
  keeper.inbound(
    JSON.stringify({
      kind: 'callback',
      id: 'worker-callback',
      name: 'host-tool',
      input: {
        name: 'echo',
        arguments: { text: 'hi' },
        _meta: { 'claudecode/toolUseId': 'tool-id' }
      }
    }) + '\n'
  )
  const entry = required(keeper.record.find(item => item.kind === 'bytes'))
  const result = bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  const opened = result.out.find(output => output.type === 'request-opened')
  if (opened?.type !== 'request-opened') throw new Error('missing tool request')
  const encoded = bundle.agent.driver.encode(
    result.state,
    {
      type: 'tool-result',
      request: opened.request,
      result: { text: 'Interrupted, outcome unknown', failed: true }
    },
    opened.request
  )
  if (!Array.isArray(encoded)) throw new Error('tool result refused')
  expect(
    JSON.parse(Buffer.from(required(encoded[0]).bytes).toString())
  ).toEqual({
    kind: 'callback-result',
    id: 'worker-callback',
    name: 'host-tool',
    result: {
      content: [{ type: 'text', text: 'Interrupted, outcome unknown' }],
      isError: true
    }
  })
})

test('model and permission changes encode separately and persist only when acknowledged', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'old', settings: { permission: 'supervised' } },
    tools: { hash: '', tools: [] }
  }).state
  const encoded = bundle.agent.driver.encode(
    state,
    {
      type: 'set-model',
      settings: {
        model: 'new',
        settings: { permission: 'accept-edits', effort: 'high', speed: true }
      }
    },
    'change-1'
  )
  if (!Array.isArray(encoded)) throw new Error('setting change refused')
  expect(
    encoded.map(item => JSON.parse(Buffer.from(item.bytes).toString()))
  ).toEqual([
    {
      kind: 'control',
      id: 'model/change-1',
      method: 'setModel',
      value: 'new',
      selection: { model: 'new' }
    },
    {
      kind: 'control',
      id: 'permission/change-1',
      method: 'setPermissionMode',
      value: 'acceptEdits'
    },
    {
      kind: 'control',
      id: 'flags/change-1',
      method: 'applyFlagSettings',
      value: { effortLevel: 'high', fastMode: true },
      selection: {
        model: 'new',
        settings: { permission: 'accept-edits', effort: 'high', speed: true }
      }
    }
  ])
  const keeper = new FakeKeeper()
  for (const item of encoded) {
    const frame = JSON.parse(Buffer.from(item.bytes).toString())
    keeper.inbound(
      JSON.stringify({
        kind: 'control-result',
        id: frame.id,
        result:
          frame.method === 'setPermissionMode' ? { mode: 'acceptEdits' } : null
      }) + '\n'
    )
    const incoming = keeper.record.at(-1)
    if (incoming?.kind !== 'bytes') throw new Error('missing bytes')
    const outgoing = { ...incoming, dir: 'out' as const, bytes: item.bytes }
    bundle.agent.fold.apply(state, outgoing, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: 'stdio#0' as ConnectionId,
          dir: 'out',
          seq: outgoing.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    })
    bundle.agent.fold.apply(state, incoming, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: 'stdio#0' as ConnectionId,
          dir: 'in',
          seq: incoming.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    })
  }
  expect(state.settings).toMatchObject({
    model: 'new',
    settings: { permission: 'accept-edits', effort: 'high', speed: true }
  })
})

test('a permission control response is accepted without inventing a confirmation rule', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'old', settings: { permission: 'supervised' } },
    tools: { hash: '', tools: [] }
  }).state
  state.controls['permission/change'] = {
    method: 'setPermissionMode',
    value: 'acceptEdits'
  }
  const keeper = new FakeKeeper()
  keeper.inbound(
    '{"kind":"control-result","id":"permission/change","result":{"mode":"default"}}\n'
  )
  const entry = required(keeper.record.at(-1))
  const outputs = bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  }).out
  expect(outputs.some(output => output.type === 'problem')).toBe(false)
  expect(state.settings['permissionMode']).toBe('default')
  expect(state.settings['settings']).toEqual({ permission: 'supervised' })
  state.controls['flags/change'] = {
    method: 'applyFlagSettings',
    value: {},
    selection: {
      model: 'new',
      settings: { permission: 'accept-edits', effort: 'high' }
    }
  }
  keeper.inbound(
    '{"kind":"control-result","id":"flags/change","result":null}\n'
  )
  const flags = required(keeper.record.at(-1))
  bundle.agent.fold.apply(state, flags, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: flags.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(state.settings['settings']).toEqual({
    permission: 'supervised',
    effort: 'high'
  })
})

test('a permission response without a mode does not invent a reported mode', () => {
  const bundle = claude({ clientName: 'Hyper' }),
    keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'old', settings: { permission: 'supervised' } },
    tools: { hash: '', tools: [] }
  }).state
  state.controls['permission/change'] = {
    method: 'setPermissionMode',
    value: 'acceptEdits'
  }
  keeper.inbound(
    '{"kind":"control-result","id":"permission/change","result":null}\n'
  )
  const entry = required(keeper.record.at(-1))
  bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(state.settings['permissionMode']).toBeUndefined()
  expect(state.settings['settings']).toEqual({ permission: 'supervised' })
})

test('an unfamiliar reported permission mode is saved and reused', () => {
  const bundle = claude({ clientName: 'Hyper' })
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'model', settings: { permission: 'full' } },
    tools: { hash: '', tools: [] }
  }).state
  state.controls['permission/change'] = {
    method: 'setPermissionMode',
    value: 'dontAsk'
  }
  const keeper = new FakeKeeper()
  keeper.inbound(
    '{"kind":"control-result","id":"permission/change","result":{"mode":"dontAsk"}}\n'
  )
  const entry = required(keeper.record.at(-1))
  bundle.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(state.settings['settings']).toEqual({ permission: 'dontAsk' })
  const resumed = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'resume',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: state.settings,
    resume: { vendorSessionId: 'vendor' },
    body: null,
    tools: { hash: '', tools: [] }
  })
  const start = resumed.out.find(item => item.type === 'send')
  if (start?.type !== 'send') throw new Error('missing start')
  expect(
    JSON.parse(Buffer.from(start.bytes).toString()).options.permissionMode
  ).toBe('dontAsk')
})

test('the worker name follows its recorded start and changes only on a new process', () => {
  const provider = claude({ clientName: 'Hyper' })
  const tool = {
    name: 'echo',
    description: 'Echo',
    inputSchema: { type: 'object' },
    schemaVersion: 1
  }
  const common = {
    nodeBinary: process.execPath,
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { name: 'acme_tools', hash: '', tools: [tool] }
  }
  const fresh = provider.agent.fold.initial({ ...common, mode: 'new' })
  const start = fresh.out.find(item => item.type === 'send')
  if (start?.type !== 'send') throw Error('missing start')
  expect(JSON.parse(Buffer.from(start.bytes).toString()).host.name).toBe(
    'acme_tools'
  )
  const keeper = new FakeKeeper()
  keeper.inbound(
    JSON.stringify({ kind: 'start', host: { name: 'hyper', tools: [tool] } }) +
      '\n'
  )
  const incoming = required(keeper.record.at(-1))
  if (incoming.kind !== 'bytes') throw Error('missing frame')
  const outgoing = { ...incoming, dir: 'out' as const }
  provider.agent.fold.apply(fresh.state, outgoing, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'out',
        seq: outgoing.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(fresh.state.hostServerName).toBe('hyper')
  const change = provider.agent.driver.encode(
    fresh.state,
    { type: 'set-host-tools', tools: common.tools },
    'change'
  )
  expect(Array.isArray(change)).toBe(true)
  fresh.state.turn = 'turn'
  keeper.inbound(
    JSON.stringify({
      kind: 'message',
      message: {
        type: 'assistant',
        message: {
          id: 'msg',
          content: [{ type: 'tool_use', id: 'call', name: 'mcp__hyper__echo' }]
        }
      }
    }) + '\n'
  )
  const block = required(keeper.record.at(-1))
  if (block.kind !== 'bytes') throw Error('missing block')
  const projected = provider.agent.fold.apply(fresh.state, block, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: block.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(projected.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.started',
        kind: 'host',
        name: 'echo',
        nativeName: 'mcp__hyper__echo'
      })
    })
  )
  keeper.inbound(
    JSON.stringify({
      kind: 'callback',
      id: 'cb',
      name: 'host-tool',
      input: {
        name: 'echo',
        arguments: {},
        _meta: { 'claudecode/toolUseId': 'call' }
      }
    }) + '\n'
  )
  const callback = required(keeper.record.at(-1))
  if (callback.kind !== 'bytes') throw Error('missing callback')
  const dispatched = provider.agent.fold.apply(fresh.state, callback, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: callback.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(dispatched.out).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: expect.objectContaining({
        kind: 'tool-call',
        tool: 'echo',
        toolId: 'echo'
      })
    })
  )
  const continued = provider.agent.fold.initial({
    ...common,
    mode: 'continue',
    body: {
      session: 'vendor',
      settings: {},
      tools: [tool]
    }
  })
  expect(continued.state.hostServerName).toBe('hyper')
  const resumed = provider.agent.fold.initial({
    ...common,
    mode: 'resume',
    resume: { vendorSessionId: 'vendor' },
    body: null
  })
  const restarted = resumed.out.find(item => item.type === 'send')
  if (restarted?.type !== 'send') throw Error('missing resume start')
  expect(JSON.parse(Buffer.from(restarted.bytes).toString()).host.name).toBe(
    'acme_tools'
  )
})

test.each([
  ['hyper', 'mcp__hyper__echo'],
  ['acme_tools', 'mcp__acme_tools__echo'],
  ['acme.tools', 'mcp__acme_tools__echo']
])('matches Claude tool names for %s', (server, qualified) => {
  const provider = claude({ clientName: 'Hyper' })
  const tool = {
    name: 'echo',
    description: 'Echo',
    inputSchema: { type: 'object' },
    schemaVersion: 1
  }
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { name: server, hash: '', tools: [tool] }
  })
  state.turn = 'turn'
  const keeper = new FakeKeeper()
  keeper.inbound(
    JSON.stringify({
      kind: 'message',
      message: {
        type: 'assistant',
        message: {
          id: 'msg',
          content: [{ type: 'tool_use', id: 'call', name: qualified }]
        }
      }
    }) + '\n'
  )
  const entry = required(keeper.record.at(-1))
  if (entry.kind !== 'bytes') throw Error('missing frame')
  const result = provider.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(result.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.started',
        kind: 'host',
        name: 'echo',
        nativeName: qualified
      })
    })
  )
})

test('an empty selection remembers its conflicting server name on replay', () => {
  const provider = claude({ clientName: 'Hyper' })
  const common = {
    nodeBinary: process.execPath,
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { mcpServers: { acme_tools: { command: '/bin/node' } } },
    tools: { name: 'acme_tools', hash: '', tools: [] }
  }
  const { state, out } = provider.agent.fold.initial({ ...common, mode: 'new' })
  const start = out.find(item => item.type === 'send')
  if (start?.type !== 'send') throw Error('missing start')
  const frame = JSON.parse(Buffer.from(start.bytes).toString())
  expect(frame.host).toBeUndefined()
  const keeper = new FakeKeeper()
  keeper.inbound(JSON.stringify(frame) + '\n')
  const incoming = required(keeper.record.at(-1))
  if (incoming.kind !== 'bytes') throw Error('missing frame')
  const outgoing = { ...incoming, dir: 'out' as const }
  provider.agent.fold.apply(state, outgoing, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'out',
        seq: outgoing.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  })
  expect(state.hostServerName).toBe('acme_tools')
  const result = provider.agent.driver.encode(
    state,
    {
      type: 'set-host-tools',
      tools: {
        name: 'acme_tools',
        hash: 'x',
        tools: [
          {
            name: 'echo',
            description: 'Echo',
            inputSchema: { type: 'object' },
            schemaVersion: 1
          }
        ]
      }
    },
    'change'
  )
  expect(result).toMatchObject({
    refused: {
      code: 'host-tools-name-conflict',
      message: expect.stringContaining('acme_tools')
    }
  })
})

test('host tools are refused beside a configured server Claude names the same', () => {
  const tools = {
    name: 'acme.tools',
    hash: '',
    tools: [
      {
        name: 'echo',
        description: 'Echo',
        inputSchema: { type: 'object' },
        schemaVersion: 1
      }
    ]
  }
  const settings = { mcpServers: { acme_tools: { command: '/bin/node' } } }
  const message = expect.stringMatching(/'acme\.tools'.*'acme_tools'/)
  expect(() =>
    claudeLaunch({
      settings: {
        ...settings,
        nodePath: '/bin/node',
        workerPath: '/worker',
        sdkDirectory: '/sdk',
        env: {}
      },
      folder: '/',
      tools
    })
  ).toThrow(expect.objectContaining({ message }))
  const provider = claude({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings,
    tools: { ...tools, tools: [] }
  })
  expect(
    provider.agent.driver.encode(
      state,
      { type: 'set-host-tools', tools },
      'change'
    )
  ).toMatchObject({
    refused: { code: 'host-tools-name-conflict', message }
  })
})

test("two of the consumer's own servers that Claude names the same pass through", () => {
  const mcpServers = {
    'docs.search': { command: '/bin/node' },
    docs_search: { command: '/bin/node' }
  }
  const { out } = claude({ clientName: 'Hyper' }).agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { mcpServers },
    tools: { hash: '', tools: [] }
  })
  const start = out.find(item => item.type === 'send')
  if (start?.type !== 'send') throw Error('missing start')
  const frame = JSON.parse(Buffer.from(start.bytes).toString())
  expect(Object.keys(frame.mcpServers)).toEqual(['docs.search', 'docs_search'])
})
