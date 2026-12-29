import { expect, test } from 'vitest'
import { Catalogue } from '../../catalogue.js'
import { ContextWindow } from '../../context-window.js'
import { AntigravityCatalog } from '../catalog.js'
import { antigravityContextWindows } from '../context-windows.js'
import { AntigravityModelId } from '../model-id.js'
import { readSessionNew } from '../session-new.js'

test('Carbon variants resolve to one model and exact vendor ids', () => {
  const session = readSessionNew({
    sessionId: 'session',
    models: {
      currentModelId: 'gemini-4-carbon-high',
      availableModels: ['low', 'medium', 'high'].map(effort => ({
        modelId: `gemini-4-carbon-${effort}`,
        name: `Carbon ${effort}`,
        description: `${effort} description`
      }))
    }
  })
  const catalogue = AntigravityCatalog.catalogue(
    session,
    null,
    0,
    () => undefined
  )
  expect(catalogue.models).toHaveLength(1)
  const model = catalogue.models[0]
  if (model === undefined) throw new Error('The catalogue has no model.')
  expect(model).toMatchObject({
    id: 'gemini-4-carbon',
    maker: 'Gemini',
    family: 'Carbon',
    version: '4',
    displayName: 'Gemini 4 Carbon'
  })
  const effort = model.options.find(option => option.id === 'effort')
  expect(effort?.kind).toBe('select')
  if (effort?.kind !== 'select') return
  expect(effort.default).toBe('high')
  expect(effort.choices.map(choice => choice.vendorId)).toEqual([
    'gemini-4-carbon-low',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-high'
  ])
  expect(effort.choices.map(choice => choice.contextWindow)).toEqual(
    ['low', 'medium', 'high'].map(id =>
      ContextWindow.fromTable(
        antigravityContextWindows,
        `gemini-4-carbon-${id}`
      )
    )
  )
  expect(model.contextWindow).toEqual(effort.choices[2]?.contextWindow)
  for (const choice of effort.choices) {
    const selected = Catalogue.resolve(catalogue, {
      model: model.id,
      settings: { effort: choice.id }
    })
    expect(AntigravityModelId.vendorId(selected)).toBe(choice.vendorId)
  }
  expect(
    AntigravityModelId.vendorId(
      Catalogue.resolve(catalogue, { model: model.id })
    )
  ).toBe('gemini-4-carbon-high')
})

test.each([
  { levels: ['low', 'medium', 'high'], expected: 'gemini-4-carbon-low' },
  { levels: ['high', 'low', 'medium'], expected: 'gemini-4-carbon-high' }
])('with the current model elsewhere, Carbon $levels starts at $expected', ({
  levels,
  expected
}) => {
  const session = readSessionNew({
    sessionId: 'session',
    models: {
      currentModelId: 'gemini-3.8-flash-low',
      availableModels: [
        { modelId: 'gemini-3.8-flash-low' },
        ...levels.map(level => ({ modelId: `gemini-4-carbon-${level}` }))
      ]
    }
  })
  const catalogue = AntigravityCatalog.catalogue(
    session,
    null,
    0,
    () => undefined
  )
  expect(
    AntigravityModelId.vendorId(
      Catalogue.resolve(catalogue, { model: 'gemini-4-carbon' })
    )
  ).toBe(expected)
  expect(catalogue.models.map(model => model.vendorDefault)).toEqual([
    true,
    undefined
  ])
})
