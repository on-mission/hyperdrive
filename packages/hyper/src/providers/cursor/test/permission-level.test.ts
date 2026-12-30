import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { incarnation } from '../../../test/fake-keeper.js'
import { Catalogue } from '../../catalogue.js'
import { cursorCatalogue } from '../catalogue.js'
import { cursor } from '../index.js'
import { toSdkSelection } from '../model-id.js'
import {
  cursorPermissionLevel,
  unsupportedCursorSetting
} from '../model-selection.js'

const catalog = cursorCatalogue(
  [{ id: 'composer-2.5', displayName: 'Composer 2.5' }],
  { toolApproval: true }
)

test('catalogue marks accept-edits unavailable without SDK 1.6.1', () => {
  const legacy = cursorCatalogue(
    [{ id: 'composer-2.5', displayName: 'Composer 2.5' }],
    { toolApproval: false }
  )
  const permission = legacy.models[0]?.options.find(
    option => option.role === 'permission'
  )
  expect(permission?.kind).toBe('select')
  if (permission?.kind !== 'select') return
  expect(
    permission.choices.find(choice => choice.id === 'accept-edits')?.unavailable
  ).toBeDefined()
})

test('catalogue offers full and auto-accept edits', () => {
  const permission = catalog.models[0]?.options.find(
    option => option.role === 'permission'
  )
  expect(permission?.kind).toBe('select')
  if (permission?.kind !== 'select') return
  expect(permission.choices.map(choice => choice.id).sort()).toEqual([
    'accept-edits',
    'full'
  ])
  expect(
    permission.choices.find(choice => choice.id === 'accept-edits')?.unavailable
  ).toBeUndefined()
})

test('permission reads nested settings only', () => {
  expect(
    cursorPermissionLevel({
      permission: 'accept-edits',
      settings: { permission: 'full' }
    })
  ).toBe('full')
  expect(
    cursorPermissionLevel({
      settings: { permission: 'accept-edits' }
    })
  ).toBe('accept-edits')
})

test('accept-edits resolves on open frame only', () => {
  expect(
    Catalogue.resolve(catalog, {
      model: 'composer-2.5',
      settings: { permission: 'accept-edits' }
    }).settings
  ).toMatchObject({ permission: 'accept-edits' })
  expect(
    unsupportedCursorSetting({ settings: { permission: 'accept-edits' } })
  ).toBeUndefined()
  expect(
    cursorPermissionLevel({ settings: { permission: 'accept-edits' } })
  ).toBe('accept-edits')
  expect(
    toSdkSelection(
      { id: 'composer-2.5', displayName: 'Composer 2.5' },
      { permission: 'accept-edits' }
    )
  ).toEqual({ id: 'composer-2.5' })

  const bundle = cursor({ clientName: 'Hyper' })
  const initial = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {
      model: 'composer-2.5',
      settings: { permission: 'accept-edits' }
    },
    tools: { hash: '', tools: [] }
  })
  const { state } = initial
  const open = initial.out.find(item => item.type === 'send')
  const frame = JSON.parse(
    Buffer.from(open?.type === 'send' ? open.bytes : []).toString('utf8')
  ) as { permission?: string }
  expect(frame.permission).toBe('accept-edits')
  state.opened = true
  const encoded = bundle.agent.driver.encode(
    state,
    { type: 'prompt', text: 'hi' },
    'turn-1'
  )
  expect(
    JSON.parse(
      (Array.isArray(encoded) ? encoded[0]?.bytes : undefined)
        ?.toString('utf8')
        .trim() ?? '{}'
    )
  ).not.toHaveProperty('permission')
})

test('full access omits the approval handler path on the open frame', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const initial = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'composer-2.5', settings: { permission: 'full' } },
    tools: { hash: '', tools: [] }
  })
  const open = initial.out.find(item => item.type === 'send')
  const frame = JSON.parse(
    Buffer.from(open?.type === 'send' ? open.bytes : []).toString('utf8')
  ) as { permission?: string }
  expect(frame.permission).toBe('full')
})

test('the provider refuses an unencodable permission and setting by name', () => {
  const provider = cursor({ clientName: 'Hyper' })
  expect(() =>
    provider.agent.checkSettings?.({
      model: 'composer',
      settings: { permission: 'auto' }
    })
  ).toThrow('Cursor has no place for permission "auto"')
  expect(() =>
    provider.agent.checkSettings?.({
      model: 'composer',
      settings: { temperature: true }
    })
  ).toThrow('temperature')
})
