import { expect, test } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { incarnation } from '../../test/fake-keeper.js'
import { antigravity } from '../antigravity/index.js'
import { claudeCommandList } from '../claude/commands.js'
import { codexCommandList } from '../codex/commands.js'
import { grokCommandList } from '../grok-cli/commands.js'

// Rows as each harness sent them live (2026-12-24), shortened.

test('Codex gives no invoke text for a name it lists twice', () => {
  const skill = (name: string, path: string, more: object = {}) => ({
    name,
    description: 'A skill.',
    path,
    scope: 'repo',
    enabled: true,
    pluginId: null,
    ...more
  })
  const result = {
    data: [
      {
        cwd: '/work',
        skills: [
          skill('twice', '/work/.agents/skills/twice/SKILL.md'),
          skill('twice', '/work/.codex/skills/twice/SKILL.md'),
          skill('once', '/work/.codex/skills/once/SKILL.md'),
          skill('off', '/home/example/skills/off/SKILL.md', {
            scope: 'user',
            enabled: false
          }),
          skill('kit:make', '/home/example/kit/make/SKILL.md', {
            scope: 'user',
            pluginId: 'kit@store'
          })
        ],
        errors: []
      }
    ]
  }
  const list = codexCommandList(result)
  expect(list.raw).toBe(result)
  expect(list.commands.map(({ name, invoke }) => [name, invoke])).toEqual([
    ['twice', undefined],
    ['twice', undefined],
    ['once', '$once'],
    ['off', undefined],
    ['kit:make', '$kit:make']
  ])
  expect(list.commands[2]).toEqual({
    name: 'once',
    description: 'A skill.',
    source: 'project',
    path: '/work/.codex/skills/once/SKILL.md',
    invoke: '$once'
  })
  expect(list.commands[3]).toMatchObject({ source: 'user', disabled: true })
  expect(list.commands[4]).toMatchObject({
    source: 'plugin',
    plugin: 'kit@store'
  })
})

test('Claude rows keep only what Claude Code said', () => {
  const list = claudeCommandList([
    {
      name: 'compact',
      description: 'Free up context',
      argumentHint: '<optional instructions>',
      builtin: true
    },
    {
      name: 'probe-cmd',
      description: 'Probe command (project)',
      argumentHint: '<word>',
      source: 'project',
      descriptionEnding: ' (project)'
    },
    {
      name: 'docx',
      description: 'Word files',
      argumentHint: '',
      source: 'synced'
    }
  ])
  expect(list.commands).toEqual([
    {
      name: 'compact',
      description: 'Free up context',
      argumentHint: '<optional instructions>',
      source: 'built-in',
      invoke: '/compact'
    },
    {
      name: 'probe-cmd',
      description: 'Probe command (project)',
      argumentHint: '<word>',
      source: 'project',
      invoke: '/probe-cmd'
    },
    { name: 'docx', description: 'Word files', invoke: '/docx' }
  ])
})

test("Grok's answer maps its _meta and keeps the answer", () => {
  const update = {
    tools: [],
    commands: [
      {
        name: 'always-approve',
        description: 'Toggle',
        input: { hint: 'on|off' }
      },
      {
        name: 'probe-skill',
        description: 'Probe',
        input: null,
        _meta: {
          scope: 'local',
          path: '/work/.grok/skills/probe-skill/SKILL.md'
        }
      },
      {
        name: 'connect',
        description: 'Stripe',
        input: null,
        _meta: { scope: 'user', path: '/p/SKILL.md', pluginName: 'stripe' }
      }
    ]
  }
  const list = grokCommandList(update)
  expect(list?.raw).toBe(update)
  expect(list?.commands).toEqual([
    {
      name: 'always-approve',
      description: 'Toggle',
      argumentHint: 'on|off',
      invoke: '/always-approve'
    },
    {
      name: 'probe-skill',
      description: 'Probe',
      source: 'project',
      path: '/work/.grok/skills/probe-skill/SKILL.md',
      invoke: '/probe-skill'
    },
    {
      name: 'connect',
      description: 'Stripe',
      source: 'plugin',
      plugin: 'stripe',
      path: '/p/SKILL.md',
      invoke: '/connect'
    }
  ])
  // An answer with no list is not a list.
  expect(grokCommandList({ tools: [] })).toBeNull()
})

test('Antigravity says when no announcement is known and none is coming', () => {
  const { agent } = antigravity({ clientName: 'Test' })
  const start = {
    nodeBinary: process.execPath,
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }
  // A starting agent's announcement is still to come.
  const fresh = agent.fold.initial({ ...start, mode: 'new' }).state
  expect(agent.announcedCommands?.(fresh)).toBe('pending')
  // A fold that continues a running agent from a body saved without a list
  // (an older Hyper's) will read no announcement: it must not wait for one.
  const body = agent.turnEnd.migrate({
    fromVersion: agent.turnEnd.bodyVersion,
    body: {
      vendorSessionId: 'vendor',
      settings: {},
      socket: fresh.socket as never
    }
  })
  if ('refused' in body) throw new Error('body refused')
  const taken = agent.fold.initial({ ...start, mode: 'continue', body }).state
  expect(agent.announcedCommands?.(taken)).toBeNull()
  // The same fold with the body's kept announcement answers with it.
  const update = {
    sessionUpdate: 'available_commands_update',
    availableCommands: [{ name: 'plan', description: 'Plan carefully.' }]
  }
  const kept = agent.fold.initial({
    ...start,
    mode: 'continue',
    body: { ...body, commands: update }
  }).state
  expect(agent.announcedCommands?.(kept)).toEqual({
    commands: [
      { name: 'plan', description: 'Plan carefully.', invoke: '/plan' }
    ],
    raw: update
  })
})
