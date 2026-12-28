import { describe, expect, test } from 'vitest'
import { limitsFrom } from '../account.js'

const report = (groups: unknown): string =>
  JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups } }
  })

describe('Antigravity account limits', () => {
  test('retains separate 5-hour and weekly usage with their reset times', () => {
    const fetchedAt = 1_765_440_000_000
    expect(
      limitsFrom(
        report([
          {
            name: 'Gemini',
            buckets: [
              {
                id: 'gemini-session',
                window: '5h',
                remaining_fraction: 0.25,
                reset_time: '2026-12-12T01:02:03Z'
              }
            ]
          },
          {
            name: 'Claude/GPT',
            buckets: [
              {
                id: 'claude-week',
                window: 'weekly',
                remaining_fraction: 0.5,
                reset_time: '2026-12-18T10:00:00+02:00'
              }
            ]
          }
        ]),
        'Pro',
        fetchedAt
      )
    ).toMatchObject({
      plan: 'Pro',
      credits: null,
      raw: { status: 'SUCCESS' },
      windows: [
        {
          name: 'gemini-session',
          usedPercent: 75,
          resetsAt: Date.parse('2026-12-12T01:02:03Z'),
          windowMinutes: 300,
          status: null,
          fetchedAt
        },
        {
          name: 'claude-week',
          usedPercent: 50,
          resetsAt: Date.parse('2026-12-18T08:00:00Z'),
          windowMinutes: 10_080,
          status: null,
          fetchedAt
        }
      ]
    })
  })
})
