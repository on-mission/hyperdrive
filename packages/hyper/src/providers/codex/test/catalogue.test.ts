import { describe, expect, test } from 'vitest'
import type { JsonValue } from '../../../events/json.js'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, Incarnation } from '../../../keeper/record.js'
import type { Settings } from '../../catalogue.js'
import {
  Catalogue,
  type CatalogueModel,
  type SelectOption
} from '../../catalogue.js'
import {
  catalogueFromVendor,
  codexApplied,
  codexFullAccess,
  listModelRows
} from '../catalogue.js'
import { codex } from '../index.js'
import { CodexModelId } from '../model-id.js'
import type { CodexParams, ModelListResult } from '../protocol.js'
import { resolvedSettings } from '../state.js'

const fetchedAt = 1_796_731_200_000

const base = {
  displayName: 'GPT-6.2-Sol',
  description: 'Fast, go-to model for coding and everyday work.',
  hidden: false,
  isDefault: false,
  defaultReasoningEffort: 'low',
  supportedReasoningEfforts: [
    {
      reasoningEffort: 'low',
      description: 'Fast responses with lighter reasoning'
    },
    {
      reasoningEffort: 'xhigh',
      description: 'Extra high reasoning depth for complex problems'
    },
    {
      reasoningEffort: 'ultra',
      description: 'Maximum reasoning with automatic task delegation'
    }
  ],
  serviceTiers: [
    {
      id: 'priority',
      name: 'Fast',
      description: '2x speed, increased usage'
    }
  ],
  defaultServiceTier: null,
  upgrade: null,
  upgradeInfo: null
} satisfies JsonValue

const row = (id: string, over: Record<string, JsonValue> = {}): JsonValue => ({
  id,
  model: id,
  ...base,
  ...over
})

const read = (rows: readonly JsonValue[], plan: string | null = 'pro') =>
  catalogueFromVendor({ rows, plan, fetchedAt })

const model = (
  catalogue: ReturnType<typeof read>,
  id: string
): CatalogueModel => {
  const found = catalogue.models.find(item => item.id === id)
  if (found === undefined) throw new Error(`missing ${id}`)
  return found
}

const select = (item: CatalogueModel, id: string): SelectOption => {
  const found = item.options.find(option => option.id === id)
  if (found === undefined || found.kind !== 'select') {
    throw new Error(`missing ${id}`)
  }
  return found
}

// One listing covering every row shape the mapping tests read.
const mapped = () =>
  read([
    row('gpt-6.2-sol', { isDefault: true }),
    row('gpt-6.2-astra', {
      displayName: 'GPT-6.2-Astra',
      description: 'Most capable.',
      defaultReasoningEffort: 'low'
    }),
    row('gpt-6.1-sol', { displayName: 'GPT-6.1-Sol' }),
    row('gpt-6.3-sol', { hidden: true, displayName: 'GPT-6.3-Sol' }),
    row('gpt-5.6-sol', {
      displayName: 'GPT-5.6-Sol',
      description: 'Legacy model for coding and everyday work.',
      hidden: true,
      upgrade: 'ignored-upgrade',
      upgradeInfo: {
        model: 'gpt-6.2-sol',
        upgradeCopy: null,
        modelLink: null,
        migrationMarkdown:
          'GPT-5.6 Sol retires on December 23, 2026.\n\nSwitch to GPT-6.2 Sol to continue working in Codex.',
        retirementAt: 1_798_056_000
      }
    }),
    row('gpt-reserve', {
      displayName: 'GPT-Reserve',
      description: 'Fast and affordable agentic coding model.',
      hidden: true,
      supportedReasoningEfforts: [],
      serviceTiers: []
    }),
    row('gpt-6-luna', {
      displayName: 'GPT-6-Luna',
      defaultServiceTier: 'priority'
    }),
    row('gpt-daybreak', {
      displayName: 'Daybreak',
      model: 'gpt-daybreak',
      serviceTiers: [],
      defaultServiceTier: 'standard'
    })
  ])

describe('codex catalogue rows', () => {
  test('keeps hidden models in vendor order', () => {
    const catalogue = mapped()
    expect(catalogue.provider).toBe('codex')
    expect(catalogue.plan).toBe('pro')
    expect(catalogue.fetchedAt).toBe(fetchedAt)
    expect(catalogue.models.map(item => item.id)).toEqual([
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.1-sol',
      'gpt-6.3-sol',
      'gpt-5.6-sol',
      'gpt-reserve',
      'gpt-6-luna',
      'gpt-daybreak'
    ])
    expect(model(catalogue, 'gpt-6.2-sol').hidden).toBeUndefined()
    expect(model(catalogue, 'gpt-6.3-sol').hidden).toBe(true)
    expect(model(catalogue, 'gpt-5.6-sol').hidden).toBe(true)
    expect(model(catalogue, 'gpt-reserve').hidden).toBe(true)
  })

  test('permission and interaction are the fixed ladder', () => {
    const catalogue = read([row('gpt-6.2-sol')])
    const permission = select(model(catalogue, 'gpt-6.2-sol'), 'permission')
    expect(permission.default).toBe('full')
    expect(permission.apply.unset).toBe('send-default')
    expect(permission.choices.map(choice => choice.id)).toEqual([
      'supervised',
      'accept-edits',
      'full'
    ])
    expect(
      permission.choices.find(choice => choice.id === 'accept-edits')
        ?.description
    ).toBe(
      "Edits in the folder run without asking. So do shell commands in Codex's sandbox, which can also write to temporary folders."
    )
    expect(
      permission.choices.map(choice => choice.unavailable !== undefined)
    ).toEqual([false, false, false])
    const interaction = select(model(catalogue, 'gpt-6.2-sol'), 'interaction')
    expect(interaction.default).toBe('default')
    expect(interaction.apply.unset).toBe('omit')
    expect(interaction.choices.map(choice => choice.id)).toEqual([
      'default',
      'plan'
    ])
    const plan = interaction.choices.find(choice => choice.id === 'plan')
    expect(plan?.suspends).toBeUndefined()
    expect(plan?.unavailable).toBeUndefined()
  })
})

const solSelection = Catalogue.storedSelection({
  model: 'gpt-6.2-sol',
  settings: { permission: 'full' }
})

function wireParams(
  mode: 'new' | 'continue',
  settings: Settings,
  model = solSelection.model,
  text = 'hi',
  harnessOptions?: Record<string, Record<string, JsonValue>>
) {
  const provider = codex({ clientName: 'Hyper' })
  const incarnation = 'fixture' as Incarnation
  const connection = 'stdio#0' as ConnectionId
  const common = {
    nodeBinary: process.execPath,
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    tools: { hash: '', tools: [] }
  }
  const { state } = provider.agent.fold.initial({
    ...common,
    mode: 'new',
    settings: {
      folder: common.folder,
      model,
      settings,
      ...(harnessOptions === undefined ? {} : { harnessOptions })
    }
  })
  const stamp = { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 }
  const context = {
    incarnation,
    startByte: 0,
    anchorAt: (byteOffset: number) => ({
      incarnation,
      connection,
      dir: 'in' as const,
      seq: 1,
      byteOffset
    })
  }
  const thread = provider.agent.fold
    .apply(
      state,
      {
        kind: 'bytes',
        dir: 'in',
        connection,
        opId: null,
        stamp,
        bytes: Buffer.from('{"id":"initialize","result":{}}\n')
      },
      context
    )
    .out.find(item => item.type === 'send' && item.actionId === 'thread')
  if (thread?.type !== 'send') throw new Error('Missing thread request')
  if (mode === 'new')
    return JSON.parse(Buffer.from(thread.bytes).toString()).params
  provider.agent.fold.apply(
    state,
    {
      kind: 'bytes',
      dir: 'in',
      connection,
      opId: null,
      stamp,
      bytes: Buffer.from('{"id":"thread","result":{"thread":{"id":"thr_1"}}}\n')
    },
    context
  )
  const prompt = provider.agent.driver.encode(
    state,
    { type: 'prompt', text },
    'prompt'
  )
  if (!Array.isArray(prompt) || !prompt[0] || !('bytes' in prompt[0])) {
    throw new Error('Missing prompt request')
  }
  return JSON.parse(Buffer.from(prompt[0].bytes).toString()).params
}

describe('codex selection wire', () => {
  test.each([
    ['supervised', 'untrusted', 'read-only', 'readOnly'],
    ['accept-edits', 'on-request', 'workspace-write', 'workspaceWrite']
  ])('%s encodes thread start and every turn', (level, policy, sandbox, turnSandbox) => {
    const settings = { effort: 'low', permission: level }
    expect(wireParams('new', settings)).toMatchObject({
      approvalPolicy: policy,
      sandbox
    })
    expect(wireParams('continue', settings).sandboxPolicy).toEqual({
      type: turnSandbox
    })
  })

  test('omits serviceTier when speed is unset and sends the effort', () => {
    const applied = codexApplied({
      effort: 'high',
      permission: 'full',
      interaction: 'default'
    })
    expect(applied).toEqual({ effort: 'high', permission: codexFullAccess })
    expect(applied.serviceTier).toBeUndefined()
    const body = wireParams('new', {
      effort: 'high',
      permission: 'full',
      interaction: 'default'
    })
    expect(Object.hasOwn(body, 'serviceTier')).toBe(false)
    expect(JSON.stringify(body)).not.toContain('serviceTier')
    expect(JSON.stringify(body)).not.toContain('null')
    expect(JSON.parse(JSON.stringify(body))).toEqual({
      cwd: '/work',
      model: 'gpt-6.2-sol',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      config: { model_reasoning_effort: 'high' }
    })
  })

  test('sends the chosen tier id and the chosen effort', () => {
    const body = wireParams('new', {
      effort: 'xhigh',
      permission: 'full',
      speed: 'priority'
    })
    expect(JSON.parse(JSON.stringify(body))).toEqual({
      cwd: '/work',
      model: 'gpt-6.2-sol',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      config: { model_reasoning_effort: 'xhigh' },
      serviceTier: 'priority'
    })
  })

  test('an unknown permission is sent without a sandbox', () => {
    expect(codexApplied({ permission: 'auto' }).permission).toEqual({
      approvalPolicy: 'auto'
    })
  })

  test('changing to an unknown permission drops the old sandbox and cleared options', () => {
    expect(
      resolvedSettings({
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
        effort: 'high',
        serviceTier: 'priority',
        interaction: 'plan',
        settings: { permission: 'auto' }
      })
    ).toEqual({ settings: { permission: 'auto' }, approvalPolicy: 'auto' })
    expect(
      resolvedSettings({
        sandbox: 'read-only',
        approvalPolicy: 'untrusted',
        settings: { effort: 'low' }
      })
    ).toEqual({
      settings: { effort: 'low' },
      sandbox: 'read-only',
      approvalPolicy: 'untrusted',
      effort: 'low'
    })
    expect(resolvedSettings({ sandbox: 'read-only', settings: {} })).toEqual({
      settings: {},
      sandbox: 'read-only'
    })
  })

  test('an unlisted model can omit permission and send an unfamiliar effort', () => {
    expect(codexApplied({ effort: 'future-effort' })).toEqual({
      effort: 'future-effort',
      permission: codexFullAccess
    })
  })

  test('a stored plan interaction keeps the selected permission and effort', () => {
    expect(
      codexApplied({ effort: 'low', permission: 'full', interaction: 'plan' })
    ).toEqual({ effort: 'low', permission: codexFullAccess })
  })

  test('a model with no efforts starts and sends no effort', () => {
    const catalogue = read([
      row('gpt-reserve', { supportedReasoningEfforts: [], serviceTiers: [] })
    ])
    const resolved = Catalogue.resolve(catalogue, { model: 'gpt-reserve' })
    const applied = codexApplied(resolved.settings)
    expect(applied).toEqual({ permission: codexFullAccess })
    const body = wireParams('new', resolved.settings, resolved.model)
    expect(JSON.parse(JSON.stringify(body))).toEqual({
      cwd: '/work',
      model: 'gpt-reserve',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      config: {}
    })
  })

  test('forwards boolean effort and speed', () => {
    expect(codexApplied({ effort: true, speed: false })).toMatchObject({
      effort: true,
      serviceTier: false
    })
  })

  test('an unknown setting is refused', () => {
    expect(() =>
      codexApplied({ effort: 'low', permission: 'full', summary: 'auto' })
    ).toThrow('Codex does not take the setting "summary".')
  })
})

describe('codex turn wire', () => {
  test('passes unknown permission to Codex without a sandbox at start or turn', () => {
    const start = wireParams('new', { permission: 'auto' })
    const turn = wireParams('continue', { permission: 'auto' })
    expect(start.approvalPolicy).toBe('auto')
    expect(turn.approvalPolicy).toBe('auto')
    expect(start).not.toHaveProperty('sandbox')
    expect(turn).not.toHaveProperty('sandboxPolicy')
  })

  test('sends the chosen tier and effort with full access', () => {
    const body = wireParams(
      'continue',
      { effort: 'xhigh', permission: 'full', speed: 'priority' },
      solSelection.model,
      'hello'
    )
    expect(JSON.parse(JSON.stringify(body))).toEqual({
      threadId: 'thr_1',
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
      approvalPolicy: 'never',
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      serviceTier: 'priority',
      summary: 'auto',
      sandboxPolicy: { type: 'dangerFullAccess' }
    })
  })

  test("a consumer's reasoning summary choice is the turn's", () => {
    const turn = (harnessOptions?: Record<string, Record<string, JsonValue>>) =>
      wireParams(
        'continue',
        { permission: 'full' },
        solSelection.model,
        'hello',
        harnessOptions
      ).summary
    expect(turn()).toBe('auto')
    expect(turn({ codex: { model_reasoning_summary: 'detailed' } })).toBe(
      'detailed'
    )
    expect(turn({ codex: { model_reasoning_summary: 'none' } })).toBe('none')
  })

  test('an unset tier and effort send no key and no null', () => {
    const body = wireParams(
      'continue',
      { permission: 'full' },
      solSelection.model,
      'hello'
    )
    const wire = JSON.stringify(body)
    expect(JSON.parse(wire)).toEqual({
      threadId: 'thr_1',
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
      approvalPolicy: 'never',
      model: 'gpt-6.2-sol',
      summary: 'auto',
      sandboxPolicy: { type: 'dangerFullAccess' }
    })
    expect(Object.hasOwn(body, 'effort')).toBe(false)
    expect(Object.hasOwn(body, 'serviceTier')).toBe(false)
    expect(wire).not.toContain('null')
  })
})

type Page = { data: JsonValue[]; nextCursor?: string | null }

// A fake model/list that answers pages in order and records each call.
const pages = (answers: readonly Page[]) => {
  const calls: { params: CodexParams['model/list'] }[] = []
  const request = async (
    params: CodexParams['model/list']
  ): Promise<ModelListResult> => {
    calls.push({ params })
    const answer = answers[calls.length - 1]
    if (answer === undefined) throw new Error('no more pages')
    return { data: answer.data, nextCursor: answer.nextCursor ?? null }
  }
  return { request, calls }
}

describe('codex model/list walk', () => {
  test('pages to the end with includeHidden on every page, rows in order', async () => {
    const fake = pages([
      { data: [row('gpt-6.2-sol')], nextCursor: 'two' },
      { data: [row('gpt-6.2-astra'), row('gpt-6.1-sol')], nextCursor: null }
    ])
    const rows = await listModelRows(fake.request, {
      includeHidden: true
    })
    expect(rows).toEqual([
      row('gpt-6.2-sol'),
      row('gpt-6.2-astra'),
      row('gpt-6.1-sol')
    ])
    expect(fake.calls).toEqual([
      { params: { includeHidden: true } },
      { params: { cursor: 'two', includeHidden: true } }
    ])
  })
})

test('Codex listed model resolves to its vendor id', () => {
  const catalogue = read([row('gpt-6.2-sol', { isDefault: true })])
  const selected = Catalogue.resolve(catalogue, { model: 'gpt-6.2-sol' })
  expect(CodexModelId.vendorId(selected)).toBe('gpt-6.2-sol')
  expect(catalogue.models[0]).toMatchObject({
    maker: 'GPT',
    family: 'Sol',
    version: '6.2'
  })
})
