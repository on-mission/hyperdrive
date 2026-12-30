import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'
import { codexLaunch } from '../launch.js'

const incarnation = 'input-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
const settings = {
  folder: '/work',
  model: 'gpt-6.1-terra',
  settings: {
    permission: 'full',
    effort: 'high',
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
  vendorTools: { helpers: 'off', questions: 'off', memory: 'off' },
  executablePath: '/bin/codex',
  env: {
    PATH: '/bin',
    CODEX_HOME: '/scratch',
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Caller'
  }
}
const tools = {
  hash: 'tools',
  tools: [
    {
      name: 'local',
      schemaVersion: 1,
      description: 'local tool',
      inputSchema: { type: 'object' }
    },
    {
      name: 'trusted',
      schemaVersion: 1,
      description: 'a tool the consumer allows',
      inputSchema: { type: 'object' },
      permission: 'allow' as const
    }
  ]
}

test.each([
  'new',
  'resume',
  'fork'
] as const)('%s forwards Codex input and thread config', mode => {
  const provider = codex({ clientName: 'Caller' })
  const nodeBinary = mode === 'resume' ? '/c955/node' : '/updated/node'
  const common = {
    nodeBinary,
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    socketRoot: '/tmp/codex-test-sockets',
    settings,
    tools
  }
  const initial = provider.agent.fold.initial(
    mode === 'new'
      ? { ...common, mode: 'new' }
      : mode === 'resume'
        ? {
            ...common,
            mode: 'resume',
            resume: { vendorSessionId: 'old' },
            body: null
          }
        : {
            ...common,
            mode: 'fork',
            source: { vendorSessionId: 'old' },
            point: { kind: 'latest' }
          }
  )
  const first = initial.out.find(item => item.type === 'send')
  if (first?.type !== 'send') throw Error('missing initialize')
  expect(JSON.parse(Buffer.from(first.bytes).toString())).toMatchObject({
    method: 'initialize',
    params: { clientInfo: { name: 'Caller', title: 'Caller' } }
  })
  const entry: RecordEntry = {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from('{"id":"initialize","result":{}}\n'),
    stamp: { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 }
  }
  const context: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq: 1,
      byteOffset
    })
  }
  provider.agent.fold.apply(initial.state, entry, context)
  const thread = provider.agent.fold
    .apply(
      initial.state,
      {
        ...entry,
        bytes: Buffer.from(
          '{"id":"hyper/live-tools-config","result":{"config":{}}}\n'
        )
      },
      context
    )
    .out.find(item => item.type === 'send' && item.actionId === 'thread')
  if (thread?.type !== 'send') throw Error('missing thread request')
  const frame = JSON.parse(Buffer.from(thread.bytes).toString())
  expect(frame.method).toBe(
    mode === 'new'
      ? 'thread/start'
      : mode === 'resume'
        ? 'thread/resume'
        : 'thread/fork'
  )
  expect(frame.params).toMatchObject({
    cwd: '/work',
    model: 'gpt-6.1-terra',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    developerInstructions: 'APPEND-MARKER',
    serviceTier: 'fast',
    config: {
      model_reasoning_effort: 'high',
      'features.mcp_tool_list_changed': true,
      suppress_unstable_features_warning: true,
      'agents.enabled': false,
      'features.multi_agent': false,
      'features.multi_agent_v2': false,
      'features.memories': false,
      'memories.use_memories': false,
      'memories.generate_memories': false,
      'tools.experimental_request_user_input.enabled': false,
      'mcp_servers.server': {
        command: '/bin/node',
        args: ['/work/mcp.js'],
        env: { MCP_TOKEN: 'value' }
      }
    }
  })
  expect(frame.params.dynamicTools).toBeUndefined()
  expect(frame.params.config['mcp_servers.hyper_host_tools']).toMatchObject({
    supports_parallel_tool_calls: true,
    tool_timeout_sec: 31536000
  })
  // Only the tool the consumer allowed gets Codex's per-tool approve; the
  // other follows Codex's own permissions.
  expect(frame.params.config['mcp_servers.hyper_host_tools'].tools).toEqual({
    trusted: { approval_mode: 'approve' }
  })
  expect(
    frame.params.config['mcp_servers.hyper_host_tools']
  ).not.toHaveProperty('default_tools_approval_mode')
  expect(
    frame.params.config['mcp_servers.hyper_host_tools']
  ).not.toHaveProperty('startup_timeout_sec')
  expect(frame.params.config['mcp_servers.hyper_host_tools']).toMatchObject({
    command: nodeBinary
  })
  if (mode !== 'new') expect(frame.params.threadId).toBe('old')
  const launch = codexLaunch({ settings, folder: '/work' })
  expect(launch).toMatchObject({
    command: '/bin/codex',
    cwd: '/work',
    env: settings.env
  })
})
