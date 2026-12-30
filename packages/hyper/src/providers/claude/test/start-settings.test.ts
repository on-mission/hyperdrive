import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { Incarnation } from '../../../keeper/record.js'
import { Catalogue } from '../../catalogue.js'
import { ClaudeCatalogue } from '../catalogue.js'
import { claude } from '../index.js'
import { claudeLaunch } from '../launch.js'

const incarnation = 'input-fixture' as Incarnation
const selected = {
  permission: 'full',
  effort: 'high',
  speed: true,
  interaction: 'plan'
}
const settings = {
  folder: '/work',
  model: 'claude-haiku-5-5',
  settings: selected,
  appendSystemPrompt: 'APPEND-MARKER',
  mcpServers: {
    server: {
      command: '/bin/node',
      args: ['/work/mcp.js'],
      env: { MCP_TOKEN: 'value' }
    }
  },
  vendorTools: { helpers: 'off', questions: 'off', memory: 'off' },
  nodePath: '/bin/node',
  workerPath: '/work/worker.js',
  sdkDirectory: '/work/sdk',
  pathToClaudeCodeExecutable: '/bin/claude',
  env: {
    PATH: '/bin',
    CLAUDE_CONFIG_DIR: '/scratch',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'Caller'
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
    }
  ]
}

test.each([
  'new',
  'resume'
] as const)('%s forwards Claude input and SDK options', mode => {
  const provider = claude({ clientName: 'Caller' })
  const common = {
    nodeBinary: process.execPath,
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings,
    tools
  }
  const initial = provider.agent.fold.initial(
    mode === 'new'
      ? { ...common, mode: 'new' }
      : {
          ...common,
          mode: 'resume',
          resume: { vendorSessionId: 'old' },
          body: null
        }
  )
  const start = initial.out.find(item => item.type === 'send')
  if (start?.type !== 'send') throw Error('missing SDK start')
  const frame = JSON.parse(Buffer.from(start.bytes).toString())
  expect(frame.options).toMatchObject({
    cwd: '/work',
    ...ClaudeCatalogue.startFields(
      Catalogue.storedSelection({ model: settings.model, settings: selected })
    ),
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: 'APPEND-MARKER'
    },
    includePartialMessages: true,
    thinking: { type: 'adaptive', display: 'summarized' },
    forwardSubagentText: true,
    disallowedTools: ['Agent', 'Workflow', 'AskUserQuestion']
  })
  expect(frame.hooks).toEqual({
    PreToolUse: [{}],
    PostCompact: [{}],
    UserPromptSubmit: [{}],
    Stop: [{}]
  })
  expect(frame.mcpServers).toEqual({
    server: { command: '/bin/node', args: ['/work/mcp.js'] }
  })
  expect(frame.host.tools[0].name).toBe('local')
  if (mode === 'resume') expect(frame.options.resume).toBe('old')
  const launch = claudeLaunch({ settings, folder: '/work' })
  expect(launch).toMatchObject({
    command: '/bin/node',
    cwd: '/work',
    args: ['/work/worker.js', '/work/sdk', '/bin/claude'],
    env: { ...settings.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
  })
  expect(JSON.parse(launch.env['HYPER_CLAUDE_MCP_ENV']!)).toEqual({
    server: { MCP_TOKEN: 'value' }
  })
})

test("a consumer's Claude settings stay under the paths Hyper writes", () => {
  const start = (extra: Record<string, unknown>) => {
    const initial = claude({ clientName: 'Caller' }).agent.fold.initial({
      mode: 'new',
      nodeBinary: process.execPath,
      folder: '/work',
      sessionId: 'session' as SessionId,
      incarnation,
      settings: { ...settings, ...extra },
      tools
    })
    const sent = initial.out.find(item => item.type === 'send')
    if (sent?.type !== 'send') throw Error('missing SDK start')
    return JSON.parse(Buffer.from(sent.bytes).toString()).options.settings
  }
  const given = {
    bashEditDiffEnabled: true,
    permissions: { allow: ['Read'], deny: ['WebFetch'] }
  }
  const harnessOptions = { claude: { settings: given } }
  // `speed: true` in the selection is Hyper's fast mode.
  expect(start({ harnessOptions })).toEqual({ ...given, fastMode: true })
  expect(start({ harnessOptions, askTools: ['Bash'] })).toEqual({
    ...given,
    fastMode: true,
    permissions: { ...given.permissions, ask: ['Bash'] }
  })
  expect(start({ harnessOptions, settings: { permission: 'full' } })).toEqual(
    given
  )
})

test('a settings file path passes unless Hyper must write into it', () => {
  const start = (selection: Record<string, string | boolean>) => {
    const initial = claude({ clientName: 'Caller' }).agent.fold.initial({
      mode: 'new',
      nodeBinary: process.execPath,
      folder: '/work',
      sessionId: 'session' as SessionId,
      incarnation,
      settings: {
        ...settings,
        settings: selection,
        harnessOptions: { claude: { settings: '/work/settings.json' } }
      },
      tools
    })
    const sent = initial.out.find(item => item.type === 'send')
    if (sent?.type !== 'send') throw Error('missing SDK start')
    return JSON.parse(Buffer.from(sent.bytes).toString()).options.settings
  }
  expect(start({ permission: 'full' })).toBe('/work/settings.json')
  // `speed` is Hyper's fast mode, which it writes into `settings`.
  expect(() => start({ permission: 'full', speed: true })).toThrow(
    expect.objectContaining({
      kind: 'invalid-request',
      message: expect.stringContaining('settings.fastMode')
    })
  )
})

test("a consumer's settingSources reaches Claude, an empty list too", () => {
  const initial = claude({ clientName: 'Caller' }).agent.fold.initial({
    mode: 'new',
    nodeBinary: process.execPath,
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {
      ...settings,
      harnessOptions: { claude: { settingSources: [] } }
    },
    tools
  })
  const sent = initial.out.find(item => item.type === 'send')
  if (sent?.type !== 'send') throw Error('missing SDK start')
  expect(
    JSON.parse(Buffer.from(sent.bytes).toString()).options.settingSources
  ).toEqual([])
})

test('only the selected server name conflicts with an app MCP server', () => {
  const named = { ...tools, name: 'acme_tools' }
  expect(() =>
    claudeLaunch({
      folder: '/work',
      tools: named,
      settings: {
        ...settings,
        mcpServers: { acme_tools: { command: '/bin/node' } }
      }
    })
  ).toThrow(/acme_tools/)
  expect(() =>
    claudeLaunch({
      folder: '/work',
      tools: named,
      settings: { ...settings, mcpServers: { hyper: { command: '/bin/node' } } }
    })
  ).not.toThrow()
})
