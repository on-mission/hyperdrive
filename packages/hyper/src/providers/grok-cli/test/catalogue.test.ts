import { describe, expect, test } from 'vitest'
import { HyperFailure } from '../../../failure.js'
import { Catalogue } from '../../catalogue.js'
import { GrokCatalog } from '../catalog.js'
import { GrokModelId } from '../model-id.js'

const row = (
  model: { modelId?: string; id?: string },
  effort: { value?: string; id?: string; label?: string; default?: boolean }[]
) => ({
  ...model,
  name: model.modelId ?? model.id ?? 'Grok',
  _meta: {
    reasoningEfforts: effort
  }
})

describe('Grok catalogue ids', () => {
  const initialize = {
    _meta: {
      modelState: {
        currentModelId: 'grok-4.5',
        availableModels: [
          row({ modelId: 'grok-4.5' }, [
            { value: 'low', label: 'Low' },
            { value: 'high', label: 'High', default: true }
          ]),
          row({ modelId: 'grok-4.5-build-fast' }, [
            { value: 'high', label: 'High', default: true }
          ]),
          row({ modelId: 'not-a-grok-id', id: 'grok-2.0' }, [
            { value: 'low', label: 'Low', default: true },
            { value: 'low', label: 'Low' },
            { value: 'max' }
          ]),
          row({ id: 'grok-3.1' }, [{ id: 'low', label: 'Low', default: true }]),
          row({ modelId: 'custom-only' }, [
            { value: 'low', label: 'Low', default: true }
          ])
        ]
      }
    }
  }

  test('a catalogue id is the id a session can start', () => {
    const catalogue = GrokCatalog.catalogue({
      initialize,
      plan: null,
      fetchedAt: 0,
      onSkip: () => undefined
    })
    const ids = catalogue.models.map(model => model.id)
    expect(ids).toEqual([
      'grok-4.5',
      'grok-4.5-build',
      'not-a-grok-id',
      'grok-3.1',
      'custom-only'
    ])
    const current = catalogue.models.find(model => model.id === 'grok-4.5')
    const effort = current?.options.find(
      option => option.id === GrokCatalog.optionId.effort
    )
    const permission = current?.options.find(
      option => option.id === GrokCatalog.optionId.permission
    )
    const interaction = current?.options.find(
      option => option.id === GrokCatalog.optionId.interaction
    )
    expect(effort?.kind === 'select' && effort.default).toBe('high')
    expect(permission?.kind === 'select' && permission.default).toBe(
      GrokCatalog.choiceId.full
    )
    expect(interaction?.kind === 'select' && interaction.default).toBe(
      GrokCatalog.choiceId.default
    )
    expect(
      GrokModelId.vendorId(
        Catalogue.storedSelection({
          model: 'grok-4.5',
          settings: {
            [GrokCatalog.optionId.permission]: GrokCatalog.choiceId.full,
            [GrokCatalog.optionId.interaction]: GrokCatalog.choiceId.default,
            [GrokCatalog.optionId.effort]: 'high'
          }
        })
      )
    ).toBe('grok-4.5')
    expect(
      Catalogue.storedSelection({
        model: 'grok-4.5',
        settings: {
          [GrokCatalog.optionId.permission]: GrokCatalog.choiceId.full,
          [GrokCatalog.optionId.interaction]: GrokCatalog.choiceId.default,
          [GrokCatalog.optionId.effort]: 'high'
        }
      }).settings['effort']
    ).toBe('high')
    expect(
      GrokModelId.vendorId(
        Catalogue.resolve(catalogue, { model: 'grok-4.5-build' })
      )
    ).toBe('grok-4.5-build-fast')
    expect(current?.recommended).toBe(true)
    expect(
      catalogue.models.find(model => model.id === 'grok-4.5-build')?.recommended
    ).toBe(true)
    expect(
      catalogue.models.find(model => model.id === 'custom-only')?.recommended
    ).toBe(false)
    expect(current?.vendorDefault).toBe(true)
  })
})

test('Grok standard and fast rows resolve to their exact vendor ids', () => {
  const initialize = {
    _meta: {
      modelState: {
        currentModelId: 'grok-4.7-build',
        availableModels: [
          row({ modelId: 'grok-4.7-build' }, [
            { value: 'high', label: 'High', default: true }
          ]),
          row({ modelId: 'grok-4.7-build-fast' }, [
            { value: 'high', label: 'High', default: true }
          ])
        ]
      }
    }
  }
  const catalogue = GrokCatalog.catalogue({
    initialize,
    plan: null,
    fetchedAt: 0,
    onSkip: () => undefined
  })
  expect(catalogue.models).toHaveLength(1)
  expect(catalogue.models[0]).toMatchObject({
    id: 'grok-4.7-build',
    maker: 'Grok',
    family: 'Build',
    version: '4.7'
  })
  const speed = catalogue.models[0]?.options.find(
    option => option.id === 'speed'
  )
  expect(speed?.kind).toBe('select')
  if (speed?.kind !== 'select') return
  expect(speed.choices.map(choice => choice.vendorId)).toEqual([
    'grok-4.7-build',
    'grok-4.7-build-fast'
  ])
  for (const choice of speed.choices) {
    const selected = Catalogue.resolve(catalogue, {
      model: 'grok-4.7-build',
      settings: { speed: choice.id }
    })
    expect(GrokModelId.vendorId(selected)).toBe(choice.vendorId)
  }
})

test('a signed-in 2.0.25 model list has no effort list and keeps composer', () => {
  const catalogue = GrokCatalog.catalogue({
    initialize: {
      _meta: {
        modelState: {
          currentModelId: 'grok-4.7',
          availableModels: [
            {
              modelId: 'grok-4.7',
              name: 'Grok 4.7',
              description: 'default',
              _meta: { totalContextTokens: 256000 }
            },
            {
              modelId: 'composer-2.5',
              name: 'Composer 2.5',
              _meta: { totalContextTokens: 200000 }
            }
          ]
        }
      }
    },
    plan: null,
    fetchedAt: 1,
    onSkip: () => undefined
  })
  expect(catalogue.plan).toBeNull()
  expect(catalogue.defaultModelId).toBe('grok-4.7')
  expect(catalogue.models.map(model => model.id)).toEqual([
    'grok-4.7',
    'composer-2.5'
  ])
  const grok = catalogue.models.find(model => model.id === 'grok-4.7')
  const composer = catalogue.models.find(model => model.id === 'composer-2.5')
  expect(grok?.contextWindow).toEqual({ tokens: 256000, source: 'vendor' })
  expect(composer?.contextWindow).toEqual({
    tokens: 200000,
    source: 'vendor'
  })
  expect(grok?.options.some(option => option.id === 'effort')).toBe(false)
  expect(grok?.vendorDefault).toBe(true)
  expect(composer?.version).toBeNull()
  expect(composer?.vendorDefault).toBeUndefined()
})

test('over stdio every permission level is offered but accept-edits, which Grok refuses there', () => {
  const catalogue = GrokCatalog.stdioPermissions(
    GrokCatalog.catalogue({
      initialize: {
        _meta: {
          modelState: {
            currentModelId: 'grok-4.5',
            availableModels: [{ modelId: 'grok-4.5', name: 'Grok 4.5' }]
          }
        }
      },
      plan: null,
      fetchedAt: 0,
      onSkip: () => undefined
    })
  )
  const permission = catalogue.models[0]?.options.find(
    option => option.id === GrokCatalog.optionId.permission
  )
  if (permission?.kind !== 'select') throw new Error('no permission option')
  expect(
    permission.choices.map(choice => [choice.id, choice.unavailable ?? null])
  ).toEqual([
    ['supervised', null],
    [
      'accept-edits',
      { reason: 'Grok runs this level only on its daemon, not over stdio.' }
    ],
    ['auto', null],
    ['full', null]
  ])
})
