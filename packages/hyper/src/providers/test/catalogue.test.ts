import { describe, expect, test } from 'vitest'
import { Catalogue, catalogueSchema } from '../catalogue.js'

const apply = (unset: 'omit' | 'send-default' = 'send-default') => ({
  when: 'start' as const,
  unset,
  scope: 'session' as const
})
const catalogue = catalogueSchema.parse({
  provider: 'example',
  plan: 'demo',
  fetchedAt: 0,
  defaultModelId: 'base',
  models: [
    {
      id: 'base',
      maker: 'Example',
      family: null,
      version: null,
      displayName: 'Base',
      recommended: true,
      contextWindow: { tokens: 1000, source: 'hyper' },
      options: [
        {
          id: 'speed',
          label: 'Speed',
          kind: 'select',
          role: 'speed',
          default: 'standard',
          apply: apply(),
          choices: [
            {
              id: 'standard',
              label: 'Standard',
              vendorId: 'base',
              contextWindow: { tokens: 1000, source: 'hyper' }
            },
            {
              id: 'fast',
              label: 'Fast',
              vendorId: 'base-fast',
              contextWindow: { tokens: 800, source: 'vendor' }
            }
          ]
        },
        {
          id: 'effort',
          label: 'Effort',
          kind: 'select',
          default: 'high',
          apply: apply(),
          choices: [
            { id: 'high', label: 'High' },
            { id: 'low', label: 'Low' }
          ]
        },
        {
          id: 'permission',
          label: 'Permission',
          kind: 'select',
          default: 'full',
          apply: apply(),
          choices: [
            {
              id: 'read-only',
              label: 'Read only',
              unavailable: { reason: 'Not selectable.' }
            },
            { id: 'full', label: 'Full' }
          ]
        },
        {
          id: 'extra',
          label: 'Extra',
          kind: 'boolean',
          default: false,
          unavailable: { reason: 'Not offered.' },
          apply: apply('omit')
        }
      ]
    }
  ]
})

describe('Catalogue.resolve', () => {
  test('fills variant and setting defaults', () => {
    expect(Catalogue.resolve(catalogue, { model: 'base' })).toEqual({
      model: 'base',
      settings: { speed: 'standard', effort: 'high', permission: 'full' }
    })
    expect(
      Catalogue.resolve(catalogue, {
        model: 'base',
        settings: { speed: 'fast', effort: 'low' }
      })
    ).toEqual({
      model: 'base',
      settings: { speed: 'fast', effort: 'low', permission: 'full' }
    })
  })
  test('keeps explicitly chosen settings for an unlisted model', () => {
    expect(
      Catalogue.resolve(catalogue, {
        model: 'new-beta',
        settings: { effort: 'future', speed: true }
      })
    ).toEqual({
      model: 'new-beta',
      settings: { effort: 'future', speed: true }
    })
    expect(
      Catalogue.carryOver(catalogue, {
        model: 'new-beta',
        stored: { permission: 'full', speed: 'fast' },
        given: { speed: null, effort: 'future' }
      })
    ).toEqual({ effort: 'future', permission: 'full' })
  })
  test('passes unlisted and unavailable values through', () => {
    const settings = {
      effort: 'max',
      permission: 'read-only',
      extra: true,
      nope: 'high'
    }
    expect(
      Catalogue.resolve(catalogue, { model: 'base', settings }).settings
    ).toMatchObject(settings)
  })
})

// Switch targets for `carryOver`. `wide` offers no speed and other
// efforts, and its permission takes `ask` besides the default `full`.
// `narrow` offers `full` only.
const switchModel = (
  id: string,
  permissions: readonly string[],
  options: readonly unknown[]
) => ({
  id,
  maker: 'Example',
  family: null,
  version: null,
  displayName: id,
  recommended: false,
  contextWindow: { tokens: 1000, source: 'hyper' },
  options: [
    ...options,
    {
      id: 'permission',
      label: 'Permission',
      kind: 'select',
      default: 'full',
      apply: apply(),
      choices: permissions.map(choice => ({ id: choice, label: choice }))
    }
  ]
})
const switching = catalogueSchema.parse({
  ...catalogue,
  models: [
    ...catalogue.models,
    switchModel(
      'wide',
      ['full', 'ask'],
      [
        {
          id: 'effort',
          label: 'Effort',
          kind: 'select',
          default: 'max',
          apply: apply(),
          choices: [
            { id: 'high', label: 'High' },
            { id: 'max', label: 'Max' }
          ]
        }
      ]
    ),
    switchModel('narrow', ['full'], [])
  ]
})

describe('Catalogue.carryOver', () => {
  const rows: readonly {
    name: string
    model: string
    stored: Record<string, string>
    given: Record<string, string | null>
    // What carryOver returns, then what `resolve` makes of it; or the
    // refusal's message.
    expected: {
      settings: Record<string, string>
      resolved: Record<string, string>
    }
  }[] = [
    {
      name: 'a stored setting the new model offers carries over',
      model: 'wide',
      stored: { effort: 'high', permission: 'full' },
      given: {},
      expected: {
        settings: { effort: 'high', permission: 'full' },
        resolved: { effort: 'high', permission: 'full' }
      }
    },
    {
      name: 'a given value wins over the stored one',
      model: 'wide',
      stored: { effort: 'high', permission: 'full' },
      given: { effort: 'max' },
      expected: {
        settings: { effort: 'max', permission: 'full' },
        resolved: { effort: 'max', permission: 'full' }
      }
    },
    {
      name: 'null fills its launch default immediately',
      model: 'wide',
      stored: { effort: 'high', permission: 'full' },
      given: { effort: null },
      expected: {
        settings: { permission: 'full', effort: 'max' },
        resolved: { effort: 'max', permission: 'full' }
      }
    },
    {
      name: 'an unoffered setting gives way to the new model default',
      model: 'wide',
      stored: { speed: 'fast', effort: 'low', permission: 'full' },
      given: {},
      expected: {
        settings: { effort: 'low', permission: 'full' },
        resolved: { effort: 'low', permission: 'full' }
      }
    },
    {
      name: 'clearing a stored level equal to the default is allowed',
      model: 'wide',
      stored: { permission: 'full' },
      given: { permission: null },
      expected: {
        settings: { permission: 'full' },
        resolved: { effort: 'max', permission: 'full' }
      }
    },
    {
      name: 'an explicit permission replaces the stored level',
      model: 'wide',
      stored: { permission: 'full' },
      given: { permission: 'ask' },
      expected: {
        settings: { permission: 'ask' },
        resolved: { effort: 'max', permission: 'ask' }
      }
    },
    {
      name: 'clearing a stored level uses the new model default',
      model: 'wide',
      stored: { permission: 'ask' },
      given: { permission: null },
      expected: {
        settings: { permission: 'full' },
        resolved: { effort: 'max', permission: 'full' }
      }
    },
    {
      name: 'an unsupported stored level gives way to the new default',
      model: 'narrow',
      stored: { permission: 'ask' },
      given: {},
      expected: {
        settings: { permission: 'ask' },
        resolved: { permission: 'ask' }
      }
    }
  ]
  test.each(rows)('$name', ({ model, stored, given, expected }) => {
    const settings = Catalogue.carryOver(switching, { model, stored, given })
    expect(settings).toEqual(expected.settings)
    expect(Catalogue.resolve(switching, { model, settings }).settings).toEqual(
      expected.resolved
    )
  })
})

describe('catalogue schema', () => {
  test('resume trusts a stored selection', () => {
    expect(
      Catalogue.storedSelection({
        model: 'gone',
        settings: { permission: 'read-only' }
      })
    ).toEqual({ model: 'gone', settings: { permission: 'read-only' } })
  })
})

test('a cleared value uses only its own catalogue default', () => {
  expect(
    Catalogue.carryOver(catalogue, {
      model: 'base',
      stored: { permission: 'read-only', effort: 'low' },
      given: { permission: null }
    })
  ).toEqual({ permission: 'full', effort: 'low' })
  expect(
    Catalogue.carryOver(catalogue, {
      model: 'unlisted',
      stored: { permission: 'full' },
      given: { permission: null }
    })
  ).toEqual({})
})

test('switching carries only values offered by the target model', () => {
  expect(
    Catalogue.carryOver(catalogue, {
      model: 'base',
      stored: { permission: 'full', interaction: 'plan', effort: 'not-listed' },
      given: {},
      switching: true
    })
  ).toEqual({ permission: 'full' })
  expect(
    Catalogue.carryOver(catalogue, {
      model: 'base',
      stored: { permission: 'full', interaction: 'plan', effort: 'not-listed' },
      given: {},
      switching: false
    })
  ).toEqual({ permission: 'full', interaction: 'plan', effort: 'not-listed' })
})
