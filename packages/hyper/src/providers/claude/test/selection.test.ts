import { PassThrough } from 'node:stream'
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { incarnation } from '../../../test/fake-keeper.js'
import { Catalogue } from '../../catalogue.js'
import { ClaudeCatalogue } from '../catalogue.js'
import { claude } from '../index.js'
import { serveClaudeWorker } from '../worker-stdio.js'

const cases: Array<Record<string, string | boolean>> = [
  {},
  { permission: 'supervised' },
  { permission: 'accept-edits' },
  { permission: 'auto' },
  { permission: 'full' },
  { interaction: 'plan', permission: 'full' },
  {
    permission: 'supervised',
    effort: 'high',
    speed: true,
    interaction: 'default'
  }
]

test.each(
  cases
)('catalogue selection %j reaches SDK start options and change controls', settings => {
  const bundle = claude({ clientName: 'Hyper' })
  const model = 'claude-haiku-5-5'
  const fields = ClaudeCatalogue.startFields(
    Catalogue.storedSelection({ model, settings })
  )
  const initial = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model, settings, folder: '/work' },
    tools: { hash: '', tools: [] }
  })
  const start = initial.out.find(output => output.type === 'send')
  if (start?.type !== 'send') throw new Error('missing SDK start')
  const frame = JSON.parse(Buffer.from(start.bytes).toString())
  expect(frame.options).toMatchObject(fields)
  const controls = bundle.agent.driver.encode(
    initial.state,
    { type: 'set-model', settings: { model, settings } },
    'change'
  )
  if (!Array.isArray(controls)) throw new Error('change refused')
  const writes = controls.map(control =>
    JSON.parse(Buffer.from(control.bytes).toString())
  )
  expect(writes).toContainEqual({
    kind: 'control',
    id: 'model/change',
    method: 'setModel',
    value: fields.model,
    selection: { model }
  })
  expect(writes).toContainEqual({
    kind: 'control',
    id: 'permission/change',
    method: 'setPermissionMode',
    value: fields.permissionMode
  })
  expect(writes).toContainEqual({
    kind: 'control',
    id: 'flags/change',
    method: 'applyFlagSettings',
    value: {
      effortLevel: fields.effort ?? null,
      fastMode: fields.settings?.fastMode ?? null
    },
    selection: { model, settings }
  })
})

test('worker passes mapped start options and all three change controls to the SDK', async () => {
  const stdin = new PassThrough(),
    stdout = new PassThrough()
  let options: Options | undefined
  const calls: unknown[] = []
  serveClaudeWorker({
    stdin,
    stdout,
    sdk: {
      query: input => {
        options = input.options
        return {
          close() {},
          setModel: async (model: unknown) => {
            calls.push(['model', model])
          },
          setPermissionMode: async (mode: unknown) => {
            calls.push(['permission', mode])
            return { mode }
          },
          applyFlagSettings: async (flags: unknown) => {
            calls.push(['flags', flags])
          },
          async *[Symbol.asyncIterator]() {
            await new Promise<void>(() => {})
          }
        } as unknown as Query
      },
      createSdkMcpServer: () => {
        throw new Error('unexpected')
      }
    }
  })
  const bundle = claude({ clientName: 'Hyper' }),
    model = 'claude-haiku-5-5',
    settings = { permission: 'supervised', effort: 'high', speed: true }
  const initial = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model, settings, folder: '/work' },
    tools: { hash: '', tools: [] }
  })
  const start = initial.out.find(output => output.type === 'send')
  if (start?.type !== 'send') throw new Error('missing SDK start')
  stdin.write(start.bytes)
  expect(options).toMatchObject({
    model,
    permissionMode: 'default',
    effort: 'high',
    settings: { fastMode: true }
  })
  const controls = bundle.agent.driver.encode(
    initial.state,
    {
      type: 'set-model',
      settings: {
        model,
        settings: { permission: 'accept-edits', effort: 'low', speed: false }
      }
    },
    'change'
  )
  if (!Array.isArray(controls)) throw new Error('change refused')
  for (const control of controls) stdin.write(control.bytes)
  await vi.waitFor(() =>
    expect(calls).toEqual([
      ['model', model],
      ['permission', 'acceptEdits'],
      ['flags', { effortLevel: 'low', fastMode: false }]
    ])
  )
  stdin.write('{"kind":"close"}\n')
})

test('selection controls wait for the preceding SDK call while interrupt remains available', async () => {
  const stdin = new PassThrough(),
    stdout = new PassThrough()
  const calls: string[] = []
  let release: () => void = () => {}
  const waiting = new Promise<void>(resolve => {
    release = resolve
  })
  serveClaudeWorker({
    stdin,
    stdout,
    sdk: {
      query: () =>
        ({
          close() {},
          setModel: async () => {
            calls.push('model')
            await waiting
          },
          setPermissionMode: async () => {
            calls.push('permission')
          },
          applyFlagSettings: async () => {
            calls.push('flags')
          },
          interrupt: async () => {
            calls.push('interrupt')
          },
          async *[Symbol.asyncIterator]() {
            await new Promise<void>(() => {})
          }
        }) as unknown as Query,
      createSdkMcpServer: () => {
        throw new Error('unexpected')
      }
    }
  })
  const send = (frame: unknown) => stdin.write(`${JSON.stringify(frame)}\n`)
  send({ kind: 'start' })
  send({ kind: 'control', id: 'm', method: 'setModel', value: 'new' })
  send({
    kind: 'control',
    id: 'p',
    method: 'setPermissionMode',
    value: 'default'
  })
  send({
    kind: 'control',
    id: 'f',
    method: 'applyFlagSettings',
    value: { fastMode: true }
  })
  send({ kind: 'control', id: 'i', method: 'interrupt' })
  await vi.waitFor(() => expect(calls).toEqual(['interrupt', 'model']))
  release()
  await vi.waitFor(() =>
    expect(calls).toEqual(['interrupt', 'model', 'permission', 'flags'])
  )
  send({ kind: 'close' })
})
