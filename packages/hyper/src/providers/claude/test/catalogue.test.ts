import { describe, expect, test } from 'vitest'
import { Catalogue } from '../../catalogue.js'
import { ClaudeCatalogue } from '../catalogue.js'
import { ClaudeModelId } from '../model-id.js'

const fetchedAt = 1_796_731_200_000

const account = {
  subscriptionType: 'Claude Ultra',
  apiProvider: 'firstParty',
  email: 'person@example.com'
}

const levels = ['low', 'medium', 'high', 'xhigh', 'max']

const row = (fields: {
  value: string
  displayName: string
  resolvedModel?: string
  description?: string
  supportsEffort?: boolean
  supportedEffortLevels?: string[]
  supportsFastMode?: boolean
  supportsAutoMode?: boolean
}) => fields

const opus = row({
  value: 'opus',
  resolvedModel: 'claude-opus-5-5',
  displayName: 'Opus 5.5',
  description: 'Opus text',
  supportsEffort: true,
  supportedEffortLevels: levels,
  supportsFastMode: true,
  supportsAutoMode: true
})

const init = (
  models: ReturnType<typeof row>[],
  pace: {
    fast_mode_state?: string
    fast_mode_disabled_reason?: string
    subscriptionType?: string | null
  } = {}
) => ({
  account: {
    ...account,
    ...(pace.subscriptionType === undefined
      ? {}
      : { subscriptionType: pace.subscriptionType })
  },
  models,
  ...(pace.fast_mode_state === undefined
    ? {}
    : { fast_mode_state: pace.fast_mode_state }),
  ...(pace.fast_mode_disabled_reason === undefined
    ? {}
    : { fast_mode_disabled_reason: pace.fast_mode_disabled_reason })
})

const ready = (value: unknown) => {
  const built = ClaudeCatalogue.fromInit(value, fetchedAt)
  if (built.kind !== 'ready') {
    throw new Error('expected a ready catalogue')
  }
  return built
}

const model = (value: ReturnType<typeof ready>, id: string) => {
  const found = value.catalogue.models.find(item => item.id === id)
  if (found === undefined) throw new Error(`missing ${id}`)
  return found
}

const option = (value: ReturnType<typeof model>, id: string) => {
  const found = value.options.find(item => item.id === id)
  if (found === undefined) throw new Error(`missing ${id}`)
  return found
}

const choiceIds = (value: ReturnType<typeof option>): string[] => {
  if (value.kind !== 'select') throw new Error(`${value.id} is not a select`)
  return value.choices.map(choice => choice.id)
}

describe('claude catalogue', () => {
  // A default row naming opus, the opus alias, and fable.
  const merged = ready(
    init(
      [
        row({
          value: 'default',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Default (recommended)',
          description: 'not a model'
        }),
        opus,
        row({
          value: 'fable',
          resolvedModel: 'claude-fable-5-2',
          displayName: 'Fable 5.2',
          description: 'Fable text',
          supportsEffort: true,
          supportedEffortLevels: levels,
          supportsFastMode: true,
          supportsAutoMode: true
        })
      ],
      {
        fast_mode_state: 'off',
        fast_mode_disabled_reason: 'sdk_opt_in_required'
      }
    )
  )

  test('merges the default row into the opus alias and keeps its name', () => {
    expect(merged.catalogue.provider).toBe('claude')
    expect(merged.catalogue.plan).toBe('Claude Ultra')
    expect(merged.catalogue.fetchedAt).toBe(fetchedAt)
    expect(merged.catalogue.defaultModelId).toBe('claude-opus-5-5')
    expect(merged.catalogue.models.map(item => item.id)).toEqual([
      'claude-opus-5-5',
      'claude-fable-5-2'
    ])
    const named = model(merged, 'claude-opus-5-5')
    expect(named.displayName).toBe('Opus 5.5')
    expect(named.description).toBe('Opus text')
    expect(named.vendorDefault).toBe(true)
    expect(named).not.toHaveProperty('hidden')
    expect(named).not.toHaveProperty('successor')
    expect(named).not.toHaveProperty('retiresAt')
    expect(named.contextWindow).toEqual({
      tokens: 1_000_000,
      source: 'estimate'
    })
    expect(
      model(
        ready(
          init([
            row({
              value: 'custom',
              resolvedModel: 'claude-custom',
              displayName: 'Custom'
            })
          ])
        ),
        'claude-custom'
      ).contextWindow
    ).toBeNull()
    expect(named.options.map(item => item.id)).toEqual([
      'effort',
      'speed',
      'permission',
      'interaction'
    ])
    expect(model(merged, 'claude-fable-5-2')).not.toHaveProperty(
      'vendorDefault'
    )
  })

  test('keeps the order Claude lists, and names no default of its own', () => {
    const { catalogue } = ready(
      init([
        row({
          value: 'haiku',
          resolvedModel: 'claude-haiku-5-5',
          displayName: 'Haiku 5.5'
        }),
        row({
          value: 'claude-opus-5-5',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'First row'
        }),
        opus
      ])
    )
    expect(catalogue.models.map(item => item.displayName)).toEqual([
      'Haiku 5.5',
      'First row'
    ])
    expect(catalogue).not.toHaveProperty('defaultModelId')
  })

  test('permission exposes auto alongside the other levels', () => {
    const permission = option(model(merged, 'claude-opus-5-5'), 'permission')
    expect(permission.kind).toBe('select')
    if (permission.kind !== 'select') return
    expect(permission.default).toBe('full')
    expect(permission.apply.unset).toBe('send-default')
    expect(choiceIds(permission)).toEqual([
      'supervised',
      'accept-edits',
      'auto',
      'full'
    ])
    expect(
      permission.choices
        .filter(choice => choice.id !== 'full')
        .map(choice => choice.unavailable?.reason)
    ).toEqual([undefined, undefined, undefined])
    expect(permission.choices.find(choice => choice.id === 'full')).toEqual({
      id: 'full',
      label: 'Full access',
      description: 'Allow commands and edits without prompts.'
    })
  })

  test('plan is available and suspends permission', () => {
    const interaction = option(model(merged, 'claude-opus-5-5'), 'interaction')
    expect(interaction.kind).toBe('select')
    if (interaction.kind !== 'select') return
    expect(interaction.apply.unset).toBe('omit')
    expect(interaction.choices.find(choice => choice.id === 'plan')).toEqual({
      id: 'plan',
      label: 'Plan',
      suspends: 'permission'
    })
  })

  test.each([
    { permission: 'supervised', mode: 'default' },
    { permission: 'accept-edits', mode: 'acceptEdits' },
    { permission: 'auto', mode: 'auto' }
  ])('$permission starts as $mode without bypass', ({ permission, mode }) => {
    const modelId = 'claude-opus-5-5'
    expect(
      ClaudeCatalogue.startFields(
        Catalogue.storedSelection({
          model: modelId,
          settings: { permission }
        })
      )
    ).toEqual({ model: modelId, permissionMode: mode })
  })
})

describe('claude start fields', () => {
  const modelId = 'claude-opus-5-5'

  test.each([
    {
      name: 'a chosen default effort sends nothing',
      selection: { effort: 'default' },
      expected: {
        model: modelId,
        permissionMode: 'bypassPermissions' as const,
        allowDangerouslySkipPermissions: true as const
      }
    },
    {
      name: 'a chosen effort is sent',
      selection: { effort: 'low', permission: 'full' },
      expected: {
        model: modelId,
        permissionMode: 'bypassPermissions' as const,
        allowDangerouslySkipPermissions: true as const,
        effort: 'low' as const
      }
    },
    {
      name: 'chosen fast mode is the flag and an omitted one is absent',
      selection: { speed: true, permission: 'full' },
      expected: {
        model: modelId,
        permissionMode: 'bypassPermissions' as const,
        allowDangerouslySkipPermissions: true as const,
        settings: { fastMode: true }
      }
    },
    {
      name: 'an explicit fast mode false is sent as false',
      selection: { speed: false },
      expected: {
        model: modelId,
        permissionMode: 'bypassPermissions' as const,
        allowDangerouslySkipPermissions: true as const,
        settings: { fastMode: false }
      }
    }
  ])('$name', rowCase => {
    const fields = ClaudeCatalogue.startFields(
      Catalogue.storedSelection({
        model: modelId,
        settings: rowCase.selection
      })
    )
    expect(fields).toEqual(rowCase.expected)
    expect(JSON.stringify(fields)).not.toContain('null')
  })

  test('plan reaches the SDK without the bypass flag', () => {
    expect(
      ClaudeCatalogue.startFields(
        Catalogue.storedSelection({
          model: modelId,
          settings: { interaction: 'plan', permission: 'full' }
        })
      )
    ).toEqual({ model: modelId, permissionMode: 'plan' })
  })

  test('forwards unlisted values for the settings Claude can send', () => {
    expect(
      ClaudeCatalogue.startFields(
        Catalogue.storedSelection({
          model: 'claude-beta',
          settings: {
            effort: 'ultra',
            speed: 'experimental',
            permission: 'new-mode'
          }
        })
      )
    ).toEqual({
      model: 'claude-beta',
      effort: 'ultra',
      settings: { fastMode: 'experimental' },
      permissionMode: 'new-mode'
    })
  })
})

test('Claude listed model resolves to its vendor id', () => {
  const catalogue = ready(init([opus])).catalogue
  const selected = Catalogue.resolve(catalogue, { model: 'claude-opus-5-5' })
  expect(ClaudeModelId.vendorId(selected)).toBe('claude-opus-5-5')
  expect(catalogue.models[0]).toMatchObject({
    maker: 'Claude',
    family: 'Opus',
    version: '5.5'
  })
})
