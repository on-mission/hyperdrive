import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import type { SessionId, SessionSettings } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import { testSocketRoot, testTempRoot } from '../../../test/temp-root.js'
import type { FoldContext } from '../../contract.js'
import { ToolSocket } from '../../tool-socket.js'
import { grok } from '../index.js'

/**
 * The settings table. Every start field is set at once. A switch is a new
 * start: Grok has no switch method, and Hyper hands the text over itself.
 * `interaction: plan` is not a launch flag and must not add `--no-plan`.
 */

const incarnation = 'input-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
const folder = '/work'
const settings = {
  model: 'grok-4.7-build',
  settings: {
    permission: 'supervised',
    effort: 'low',
    speed: 'fast',
    interaction: 'plan'
  },
  appendSystemPrompt: 'APPEND-MARKER',
  publicMcpServers: [
    {
      name: 'server',
      command: '/bin/node',
      args: ['/work/mcp.js'],
      env: { MCP_TOKEN: 'value' }
    }
  ],
  executablePath: process.execPath,
  env: { PATH: '/bin', PLAIN: 'kept' }
}
const tools = {
  hash: 'tools',
  tools: [
    {
      name: 'local',
      schemaVersion: 1,
      description: 'local tool',
      inputSchema: { type: 'object' }
    }
  ]
}
const home = mkdtempSync(join(testTempRoot(), 'grok-settings-'))
const socketRoot = testSocketRoot(home)
afterAll(() => rmSync(home, { recursive: true, force: true }))
const provider = grok({ clientName: 'Caller', home })

const common = {
  nodeBinary: process.execPath,
  folder,
  sessionId: 'session' as SessionId,
  incarnation,
  socketRoot,
  settings,
  tools
}

const open = (
  mode: 'new' | 'resume',
  nodeBinary: string,
  selection = settings
) => {
  const initial = provider.agent.fold.initial(
    mode === 'new'
      ? { ...common, nodeBinary, settings: selection, mode: 'new' }
      : {
          ...common,
          nodeBinary,
          settings: selection,
          mode: 'resume',
          resume: { vendorSessionId: 'old' },
          body: null
        }
  )
  const initialize = initial.out.find(item => item.type === 'send')
  if (initialize?.type !== 'send') throw new Error('missing initialize')
  const recorded = (seq: number, dir: 'in' | 'out', bytes: Buffer) => {
    const entry: RecordEntry = {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes,
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const context: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq,
        byteOffset
      })
    }
    return { entry, context }
  }
  const outbound = recorded(1, 'out', Buffer.from(initialize.bytes))
  const sent = provider.agent.fold.apply(
    initial.state,
    outbound.entry,
    outbound.context
  )
  const inbound = recorded(
    2,
    'in',
    Buffer.from('{"jsonrpc":"2.0","id":"initialize","result":{}}\n')
  )
  const session = provider.agent.fold
    .apply(sent.state, inbound.entry, inbound.context)
    .out.find(item => item.type === 'send')
  if (session?.type !== 'send') throw new Error('missing session')
  return {
    initialize: JSON.parse(Buffer.from(initialize.bytes).toString()) as {
      method?: string
      params?: unknown
    },
    session: JSON.parse(Buffer.from(session.bytes).toString()) as {
      method?: string
      params?: Record<string, unknown>
    }
  }
}

test.each([
  ['new', 'new'],
  ['resume', 'resume'],
  ['switch', 'new']
] as const)('%s forwards the start fields Grok reads', async (_label, mode) => {
  const nodeBinary = mode === 'resume' ? '/c955/node' : '/updated/node'
  const launch = await provider.agent.launchSpec({ ...common, mode: 'new' })
  expect(launch.command).toBe(process.execPath)
  expect(launch.cwd).toBe(folder)
  expect(launch.args).toEqual([
    '--permission-mode',
    'default',
    'agent',
    '--model',
    'grok-4.7-build-fast',
    '--reasoning-effort',
    'low',
    '--no-leader',
    'stdio'
  ])
  expect(launch.args).not.toContain('--no-plan')
  expect(launch.env['XAI_API_KEY']).toBeUndefined()
  expect(launch.env['GROK_CODE_XAI_API_KEY']).toBeUndefined()
  expect(launch.env['GROK_HOME']).toBe(home)
  expect(launch.env['PLAIN']).toBe('kept')
  expect(launch.env['PATH']).toBe('/bin')
  const { initialize, session } = open(mode, nodeBinary)
  expect(initialize).toMatchObject({
    method: 'initialize',
    params: { clientInfo: { name: 'Caller' } }
  })
  expect(session.method).toBe(
    mode === 'resume' ? 'session/resume' : 'session/new'
  )
  expect(session.params).toEqual({
    cwd: folder,
    mcpServers: [
      {
        name: 'server',
        command: '/bin/node',
        args: ['/work/mcp.js'],
        env: [{ name: 'MCP_TOKEN', value: 'value' }]
      },
      ...ToolSocket.server({
        nodeBinary,
        incarnation,
        tools,
        socketRoot
      })
    ],
    ...(mode === 'resume' ? { sessionId: 'old' } : {}),
    _meta:
      mode === 'resume'
        ? { yoloMode: false }
        : { rules: 'APPEND-MARKER', yoloMode: false }
  })
})

test('an unknown model is passed to Grok unchanged', async () => {
  const launch = await provider.agent.launchSpec({
    ...common,
    mode: 'new',
    settings: {
      ...settings,
      model: 'not-a-model',
      settings: { permission: 'supervised', effort: 'low' }
    }
  })
  expect(launch.args).toEqual([
    '--permission-mode',
    'default',
    'agent',
    '--model',
    'not-a-model',
    '--reasoning-effort',
    'low',
    '--no-leader',
    'stdio'
  ])
})

test('asking for plan is refused while a saved plan is left at launch', () => {
  expect(() =>
    provider.agent.checkSettings?.({
      model: 'grok',
      settings: { interaction: 'plan' }
    })
  ).toThrow('interaction')
})

test('an unknown permission is passed to Grok', async () => {
  const spec = await provider.agent.launchSpec({
    ...common,
    mode: 'new',
    settings: {
      ...settings,
      settings: { ...settings.settings, permission: 'not-a-mode' }
    }
  })
  expect(spec.args).toContain('not-a-mode')
})

test('permission table does not treat prototype properties as known levels', async () => {
  const spec = await provider.agent.launchSpec({
    ...common,
    mode: 'new',
    settings: {
      ...settings,
      settings: { ...settings.settings, permission: '__proto__' }
    }
  })
  expect(spec.args).toContain('__proto__')
})

const foldBytes = (
  state: ReturnType<typeof provider.agent.fold.initial>['state'],
  seq: number,
  dir: 'in' | 'out',
  value: unknown
) => {
  const entry: RecordEntry = {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(value)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }
  return provider.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir,
      seq,
      byteOffset
    })
  })
}

const openSession = (
  next: SessionSettings,
  result: Record<string, unknown> = {
    sessionId: 'vendor-1',
    models: { currentModelId: 'grok-4.7' }
  },
  mode: 'new' | 'resume' = 'new'
) => {
  let { state } = provider.agent.fold.initial(
    mode === 'new'
      ? { ...common, mode: 'new', settings: next }
      : {
          ...common,
          mode: 'resume',
          resume: { vendorSessionId: 'vendor-1' },
          body: null,
          settings: next
        }
  )
  state = foldBytes(state, 1, 'out', {
    jsonrpc: '2.0',
    id: 'initialize',
    method: 'initialize',
    params: {}
  }).state
  state = foldBytes(state, 2, 'in', {
    jsonrpc: '2.0',
    id: 'initialize',
    result: {}
  }).state
  state = foldBytes(state, 3, 'out', {
    jsonrpc: '2.0',
    id: 'session',
    method: mode === 'resume' ? 'session/resume' : 'session/new',
    params: {}
  }).state
  return foldBytes(state, 4, 'in', {
    jsonrpc: '2.0',
    id: 'session',
    result
  })
}

const promptWritten = (
  state: ReturnType<typeof provider.agent.fold.initial>['state']
) => {
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'prompt', text: 'Hi' },
    'p1'
  )
  if (!Array.isArray(encoded)) throw new Error('prompt was not written')
}

const confirmNote = (
  state: ReturnType<typeof provider.agent.fold.initial>['state']
) =>
  provider.agent.fold.apply(
    state,
    {
      kind: 'note',
      opId: 'note',
      bytes: Buffer.from(JSON.stringify({ type: 'confirm-model' })),
      stamp: { seq: 5, wallMs: 5, monoMs: 5, formatVersion: 1 }
    },
    {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: 'note',
        seq: 5,
        byteOffset
      })
    }
  )

test('a model is confirmed with session/set_model after the session opens', () => {
  const opened = openSession(settings)
  expect(opened.state.modelPending).toBe('grok-4.7-build-fast')
  expect(
    opened.out.flatMap(item => (item.type === 'send' ? [item.actionId] : []))
  ).toEqual([])
  expect(opened.out).toContainEqual(
    expect.objectContaining({ type: 'arm-timer', timerId: 'confirm-model' })
  )
  expect(
    provider.agent.driver.encode(
      opened.state,
      { type: 'prompt', text: 'Hi' },
      'p1'
    )
  ).toEqual({ wait: 'agent-ready' })
  const confirmed = confirmNote(opened.state)
  const send = confirmed.out.find(item => item.type === 'send')
  if (send?.type !== 'send') throw new Error('missing session/set_model')
  expect(JSON.parse(Buffer.from(send.bytes).toString())).toEqual({
    jsonrpc: '2.0',
    id: 'session/set_model',
    method: 'session/set_model',
    params: { sessionId: 'vendor-1', modelId: 'grok-4.7-build-fast' }
  })
  const accepted = foldBytes(confirmed.state, 6, 'in', {
    jsonrpc: '2.0',
    id: 'session/set_model',
    result: {}
  })
  expect(accepted.state.modelPending).toBeNull()
  const encoded = provider.agent.driver.encode(
    accepted.state,
    { type: 'prompt', text: 'Hi' },
    'p1'
  )
  if (!Array.isArray(encoded)) throw new Error('prompt was not written')
  const written = encoded[0]
  if (written === undefined || !('bytes' in written))
    throw new Error('prompt was not written')
  expect(JSON.parse(Buffer.from(written.bytes).toString())).toMatchObject({
    method: 'session/prompt',
    params: { sessionId: 'vendor-1' }
  })
})

const resumedOnDefault = {
  ...settings,
  model: 'grok-4.5',
  settings: { permission: 'supervised', effort: 'low' }
}

test('a resumed session on another model moves before the next prompt', () => {
  const opened = openSession(
    resumedOnDefault,
    { sessionId: 'vendor-1', models: { currentModelId: 'grok-4.7' } },
    'resume'
  )
  expect(opened.state.modelReported).toBe('grok-4.7')
  expect(opened.state.modelPending).toBe('grok-4.5')
  const confirmed = confirmNote(opened.state)
  const send = confirmed.out.find(item => item.type === 'send')
  if (send?.type !== 'send') throw new Error('missing session/set_model')
  expect(JSON.parse(Buffer.from(send.bytes).toString())).toMatchObject({
    method: 'session/set_model',
    params: { sessionId: 'vendor-1', modelId: 'grok-4.5' }
  })
  const accepted = foldBytes(confirmed.state, 6, 'in', {
    jsonrpc: '2.0',
    id: 'session/set_model',
    result: {}
  })
  expect(accepted.state.modelPending).toBeNull()
  expect(accepted.state.modelError).toBeNull()
  expect(accepted.state.modelReported).toBe('grok-4.5')
  expect(accepted.out.some(item => item.type === 'event')).toBe(false)
  promptWritten(accepted.state)
})

test('a nested selection with speed cleared never revives the old flattened speed on resume', async () => {
  const spec = await provider.agent.launchSpec({
    ...common,
    mode: 'resume',
    resume: { vendorSessionId: 'old' },
    body: null,
    settings: { ...settings, speed: 'fast', settings: { permission: 'full' } }
  })
  expect(spec.args).toContain('grok-4.7-build')
  expect(spec.args).not.toContain('grok-4.7-build-fast')
})

test.each([
  'full',
  'bypassPermissions'
])('the launched %s mode enables yoloMode', mode => {
  const { session } = open('new', process.execPath, {
    ...settings,
    settings: { ...settings.settings, permission: mode }
  })
  expect(session.params).toMatchObject({ _meta: { yoloMode: true } })
})

test.each([
  'new',
  'resume'
] as const)('memory off and questions off reach the Grok %s process', async mode => {
  const input = {
    ...common,
    settings: {
      ...settings,
      vendorTools: { memory: 'off', questions: 'off' }
    }
  }
  const launch = await provider.agent.launchSpec(
    mode === 'new'
      ? { ...input, mode }
      : { ...input, mode, resume: { vendorSessionId: 'old' }, body: null }
  )
  expect(launch.env['GROK_MEMORY']).toBe('0')
  expect(launch.env['GROK_ASK_USER_QUESTION']).toBe('0')
})

test('only host tools declared allow get Grok’s own allow rule, one per tool', async () => {
  const declared = (permission?: 'allow' | 'harness') => ({
    schemaVersion: 1,
    description: 'tool',
    inputSchema: { type: 'object' },
    ...(permission === undefined ? {} : { permission })
  })
  const spec = await provider.agent.launchSpec({
    ...common,
    mode: 'new',
    tools: {
      name: 'app',
      hash: 'mixed',
      tools: [
        { name: 'open_tool', ...declared('allow') },
        { name: 'asked_tool', ...declared('harness') },
        { name: 'plain_tool', ...declared() }
      ]
    }
  })
  const allows = spec.args.flatMap((arg, at) =>
    arg === '--allow' ? [spec.args[at + 1]] : []
  )
  expect(allows).toEqual(['MCPTool(app__open_tool)'])
  // Launch flags, before the subcommand.
  expect(spec.args.indexOf('--allow')).toBeLessThan(spec.args.indexOf('agent'))
  const none = await provider.agent.launchSpec({ ...common, mode: 'new' })
  expect(none.args).not.toContain('--allow')
})

test('an allow tool whose name the rule syntax would misread gets no rule', async () => {
  const declared = (name: string) => ({
    name,
    schemaVersion: 1,
    description: 'tool',
    inputSchema: { type: 'object' },
    permission: 'allow' as const
  })
  const spec = await provider.agent.launchSpec({
    ...common,
    mode: 'new',
    tools: {
      name: 'app',
      hash: 'odd',
      tools: [
        declared('fine-name_1'),
        declared('closes)here'),
        declared('wide*'),
        declared('has space')
      ]
    }
  })
  const allows = spec.args.flatMap((arg, at) =>
    arg === '--allow' ? [spec.args[at + 1]] : []
  )
  expect(allows).toEqual(['MCPTool(app__fine-name_1)'])
})
