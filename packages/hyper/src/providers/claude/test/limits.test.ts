import { describe, expect, test } from 'vitest'
import { ClaudeLimits } from '../limits.js'

const fetchedAt = 1767225600000

describe('ClaudeLimits.windows', () => {
  test('reads a recorded live frame', () => {
    const { windows, dropped } = ClaudeLimits.windows(
      {
        status: 'allowed',
        resetsAt: 1796932800,
        rateLimitType: 'seven_day',
        overageStatus: 'rejected',
        overageDisabledReason: 'out_of_credits',
        isUsingOverage: false,
        unifiedWindows: {
          seven_day: {
            utilization: 0.51,
            resetsAt: 1796932800,
            status: 'allowed'
          }
        }
      },
      fetchedAt
    )
    const sevenDay = windows.find(window => window.name === 'seven_day')
    expect(sevenDay?.usedPercent).toBeCloseTo(51)
    expect(sevenDay?.resetsAt).toBe(1796932800000)
    const overage = windows.find(window => window.name === 'overage')
    expect(overage?.status).toBe('rejected')
    expect(dropped).toEqual([])
  })
})

describe('ClaudeLimits.blocking', () => {
  const blocking = (info: Record<string, unknown>) =>
    ClaudeLimits.blocking(info, ClaudeLimits.windows(info, fetchedAt).windows)

  test('several rejected windows: the latest reset, and its name', () => {
    expect(
      blocking({
        status: 'rejected',
        overageStatus: 'rejected',
        overageDisabledReason: 'out_of_credits',
        unifiedWindows: {
          five_hour: {
            utilization: 1,
            resetsAt: 1767232800,
            status: 'rejected'
          },
          seven_day: {
            utilization: 1,
            resetsAt: 1767441600,
            status: 'rejected'
          },
          seven_day_opus: {
            utilization: 0.2,
            resetsAt: 1767500000,
            status: 'allowed'
          }
        }
      })
    ).toEqual({ resetsAt: 1767441600000, limit: 'seven_day' })
  })

  test('a rejected window paid past by overage in use is no block', () => {
    expect(
      blocking({
        status: 'rejected',
        resetsAt: 1767232800,
        rateLimitType: 'five_hour',
        overageStatus: 'allowed',
        isUsingOverage: true
      })
    ).toBeNull()
  })
})

describe('ClaudeLimits.plan', () => {
  test('maps the on-demand read to the shared limits shape', () => {
    expect(
      ClaudeLimits.plan(
        {
          subscription_type: 'max',
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 42, resets_at: '2026-12-11T15:00:00Z' },
            seven_day: { utilization: null, resets_at: null },
            seven_day_opus: null
          }
        },
        1000
      )
    ).toMatchObject({
      plan: 'max',
      windows: [
        {
          name: 'five_hour',
          usedPercent: 42,
          resetsAt: Date.parse('2026-12-11T15:00:00Z'),
          windowMinutes: 300,
          status: null,
          fetchedAt: 1000
        },
        {
          name: 'seven_day',
          usedPercent: null,
          resetsAt: null,
          windowMinutes: 10080,
          status: null,
          fetchedAt: 1000
        }
      ]
    })
  })

  test('throws on an answer it cannot read, never reading it as no limits', () => {
    expect(() => ClaudeLimits.plan({ subscription_type: 'max' }, 1000)).toThrow(
      expect.objectContaining({ kind: 'provider-unavailable' })
    )
    expect(() =>
      ClaudeLimits.plan(
        {
          subscription_type: 'max',
          rate_limits_available: true,
          rate_limits: null
        },
        1000
      )
    ).toThrow(expect.objectContaining({ kind: 'provider-unavailable' }))
  })
})

describe('the model a per-model window limits', () => {
  test('only a window over one named model gets one, read through the mapping', () => {
    const windows = ClaudeLimits.plan(
      {
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 10, resets_at: null },
          seven_day_opus: { utilization: 20, resets_at: null },
          model_scoped: [
            { display_name: 'Opus 4.8', utilization: 1, resets_at: null },
            {
              display_name: 'Claude Sonnet 5.5',
              utilization: 2,
              resets_at: null
            },
            { display_name: 'Fable', utilization: 3, resets_at: null },
            {
              display_name: 'Weekly frontier pool',
              utilization: 4,
              resets_at: null
            }
          ]
        }
      },
      1000
    ).windows
    expect(windows.map(window => [window.name, window.model])).toEqual([
      ['five_hour', null],
      ['seven_day_opus', null],
      [
        'Opus 4.8',
        {
          id: 'claude-opus-4-8',
          maker: 'Claude',
          family: 'Opus',
          version: '4.8'
        }
      ],
      [
        'Claude Sonnet 5.5',
        {
          id: 'claude-sonnet-5-5',
          maker: 'Claude',
          family: 'Sonnet',
          version: '5.5'
        }
      ],
      ['Fable', null],
      ['Weekly frontier pool', null]
    ])
  })
})
