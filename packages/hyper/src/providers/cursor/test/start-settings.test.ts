import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { Incarnation } from '../../../keeper/record.js'
import { Catalogue } from '../../catalogue.js'
import { cursorCatalogue } from '../catalogue.js'
import { cursor } from '../index.js'
import { cursorLaunch } from '../launch.js'
import { workerEnvironment } from '../worker-client.js'

const incarnation = 'input-fixture' as Incarnation
const selected = { permission: 'full' as const, effort: 'high' as const }
const settings = {
  folder: '/work',
  model: 'composer-2.5',
  settings: selected,
  appendSystemPrompt: 'APPEND-MARKER',
  mcpServers: {
    server: {
      command: '/bin/node',
      args: ['/work/mcp.js'],
      env: { MCP_TOKEN: 'value' }
    }
  },
  workerPath: '/work/worker.js',
  sdkDirectory: '/work/sdk',
  sdkEntry: '/work/sdk/1.6.1/node_modules/@cursor/sdk/dist/esm/index.js',
  loadedSdkVersion: '1.6.1',
  env: {
    PATH: '/bin',
    CURSOR_CONFIG_DIR: '/scratch'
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
  'resume',
  'continue'
] as const)('%s forwards Cursor start fields on the open or prior state', mode => {
  const provider = cursor({ clientName: 'Caller', dataDirectory: '/tmp/x' })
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
      : mode === 'resume'
        ? {
            ...common,
            mode: 'resume',
            resume: { vendorSessionId: 'old-agent' },
            body: null
          }
        : {
            ...common,
            mode: 'continue',
            body: {
              agentId: 'agent-1',
              settings,
              tools: tools.tools,
              modelId: 'composer-2.5',
              context: 'APPEND-MARKER'
            }
          }
  )
  if (mode === 'continue') {
    expect(initial.out).toEqual([])
    expect(initial.state.context).toBe('APPEND-MARKER')
    expect(initial.state.opened).toBe(true)
    const encoded = provider.agent.driver.encode(
      initial.state,
      { type: 'prompt', text: 'hi' },
      'turn-1'
    )
    if (!Array.isArray(encoded)) throw Error('encode failed')
    const frame = JSON.parse(
      Buffer.from(encoded[0]!.bytes!).toString('utf8').trim()
    )
    expect(frame.text).toContain('APPEND-MARKER')
    expect(frame).toMatchObject({
      kind: 'prompt',
      modelId: 'composer-2.5',
      effort: 'high',
      usedAppendedContext: true
    })
  } else {
    const start = initial.out.find(item => item.type === 'send')
    if (start?.type !== 'send') throw Error('missing open frame')
    const frame = JSON.parse(Buffer.from(start.bytes).toString('utf8'))
    expect(frame).toMatchObject({
      kind: 'open',
      cwd: '/work',
      modelId: 'composer-2.5',
      mcpServers: {
        server: { command: '/bin/node', args: ['/work/mcp.js'] }
      },
      host: {
        tools: [{ name: 'local', description: 'local tool' }]
      }
    })
    if (mode === 'resume') {
      expect(frame.vendorSessionId).toBe('old-agent')
      expect(initial.out).toContainEqual({
        type: 'resume-status',
        status: 'pending-first-turn'
      })
    } else {
      expect(frame.vendorSessionId).toBeUndefined()
    }
  }
  const catalog = cursorCatalogue([
    {
      id: 'composer-2.5',
      displayName: 'Composer 2.5',
      parameters: [
        {
          id: 'effort',
          values: [{ value: 'low' }, { value: 'high' }]
        }
      ]
    }
  ])
  expect(
    Catalogue.resolve(catalog, {
      model: settings.model,
      settings: selected
    }).settings
  ).toMatchObject(selected)
  const launch = cursorLaunch({
    settings,
    folder: '/work',
    nodeBinary: '/custom/node'
  })
  expect(launch).toMatchObject({
    command: '/custom/node',
    cwd: '/work',
    args: [
      '/work/worker.js',
      '/work/sdk/1.6.1/node_modules/@cursor/sdk/dist/esm/index.js',
      '1.6.1'
    ],
    env: settings.env
  })
  expect(JSON.parse(launch.env['HYPER_CURSOR_MCP_ENV']!)).toEqual({
    server: { MCP_TOKEN: 'value' }
  })
  expect(workerEnvironment()).toMatchObject({ PATH: process.env['PATH'] })
})

test('inherited question and helper settings leave Cursor startup unchanged', () => {
  const provider = cursor({ clientName: 'Caller', dataDirectory: '/tmp/x' })
  const input = {
    nodeBinary: process.execPath,
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings,
    tools,
    mode: 'new' as const
  }
  const inherited = {
    ...input,
    settings: { ...settings, vendorTools: { questions: 'off', helpers: 'off' } }
  }
  expect(cursorLaunch(inherited)).toEqual(cursorLaunch(input))
  expect(provider.agent.fold.initial(inherited).out).toEqual(
    provider.agent.fold.initial(input).out
  )
})
