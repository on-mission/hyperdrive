import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { dataFolder } from '../../../platform/data-folder.js'
import { cursorLimitsFrom } from '../limits.js'
import { createCursorServices } from '../services.js'
import dashboard from './dashboard-usage-ultra.json' with { type: 'json' }
import { writeSdkStandIn } from './sdk-stand-in.js'

test('maps Cursor plan usage and keeps both dashboard replies', async () => {
  const { me, currentPeriodUsage } = dashboard
  const fetchedAt = 1799000000000
  const reply = { kind: 'read', me, currentPeriodUsage }
  expect(cursorLimitsFrom(reply, fetchedAt)).toEqual({
    kind: 'read',
    limits: {
      plan: 'ultra',
      windows: [
        ['included-total', 45.127027027027026, "You've hit your usage limit"],
        ['included-api', 100, "You've used 100% of your included API usage"],
        ['included-auto', 43.60111111111111, null],
        ['user-spend-limit', 149, null]
      ].map(([name, usedPercent, text]) => ({
        name,
        usedPercent,
        label: text === null ? null : { text },
        model: null,
        resetsAt: 1799740952000,
        windowMinutes: 44640,
        status: null,
        fetchedAt
      })),
      credits: null,
      raw: { me, currentPeriodUsage }
    }
  })
  expect(
    cursorLimitsFrom(
      {
        ...reply,
        me: {},
        currentPeriodUsage: {
          billingCycleStart: 'not a time',
          planUsage: { totalPercentUsed: 0 },
          spendLimitUsage: { individualLimit: 100 }
        }
      },
      fetchedAt
    )
  ).toMatchObject({
    limits: {
      plan: null,
      windows: [
        { usedPercent: 0, resetsAt: null, windowMinutes: null },
        { usedPercent: null, resetsAt: null },
        { usedPercent: null, resetsAt: null },
        { usedPercent: null, resetsAt: null }
      ]
    }
  })
  const invalid = { ...reply, currentPeriodUsage: 'invalid JSON' }
  await expect(
    Promise.resolve().then(() => cursorLimitsFrom(invalid, fetchedAt))
  ).rejects.toMatchObject({
    raw: { me, currentPeriodUsage: invalid.currentPeriodUsage }
  })
})

test('reads both dashboard RPCs and preserves the distinction between exchange and dashboard errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cursor-limits-'))
  const services = createCursorServices(
    { clientName: 'Hyper test', dataDirectory: root },
    process.execPath
  )
  try {
    const providerDirectory = dataFolder.provider(root, 'cursor')
    await writeSdkStandIn(providerDirectory, 'limits-http')
    const limits = () => services.account.limits(new AbortController().signal)
    expect(await limits()).toEqual({ kind: 'signed-out' })
    expect(await limits()).toEqual({ kind: 'signed-out' })
    await expect(limits()).rejects.toMatchObject({
      kind: 'other',
      raw: {
        response: {
          status: 403,
          statusText: 'Forbidden',
          headers: { 'content-type': 'application/json' },
          body: '{"code":"unauthenticated"}'
        }
      }
    })
    expect(await limits()).toMatchObject({
      kind: 'read',
      limits: {
        plan: 'ultra',
        windows: [
          { usedPercent: 45.127027027027026 },
          { usedPercent: 100 },
          { usedPercent: 43.60111111111111, label: null },
          { usedPercent: 149 }
        ],
        raw: dashboard
      }
    })
    await expect(limits()).rejects.toMatchObject({
      kind: 'other',
      raw: {
        response: {
          status: 401,
          statusText: 'Unauthorized',
          headers: { 'content-type': 'application/json' },
          body: '{"code":"unauthenticated"}'
        }
      }
    })
    const marker = join(providerDirectory, 'limits-abort')
    const controller = new AbortController()
    const pending = services.account.limits(controller.signal)
    await vi.waitFor(async () =>
      expect(await readFile(marker, 'utf8')).toBe('started')
    )
    const reason = new Error('Limits request cancelled')
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    await vi.waitFor(async () =>
      expect(await readFile(marker, 'utf8')).toBe('aborted')
    )
  } finally {
    await services.close()
    await rm(root, { recursive: true, force: true })
  }
})
