import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { incarnation } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('permission change asks the host to restart the agent', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const { state } = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {
      model: 'composer-2.5',
      settings: { permission: 'full' }
    },
    tools: { hash: '', tools: [] }
  })
  state.opened = true
  const encoded = bundle.agent.driver.encode(
    state,
    {
      type: 'set-model',
      settings: {
        model: 'composer-2.5',
        settings: { permission: 'accept-edits' }
      }
    },
    'change-permission'
  )
  expect(encoded).toMatchObject({
    refused: { code: 'restart-required' }
  })
})

test('effort-only change still notes cursor-settings', () => {
  const bundle = cursor({ clientName: 'Hyper' })
  const { state } = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'composer-2.5', settings: { permission: 'full' } },
    tools: { hash: '', tools: [] }
  })
  state.opened = true
  const encoded = bundle.agent.driver.encode(
    state,
    {
      type: 'set-model',
      settings: {
        model: 'composer-2.5',
        settings: { effort: 'high' }
      }
    },
    'change-effort'
  )
  expect(encoded).toEqual([
    expect.objectContaining({
      note: expect.objectContaining({ type: 'cursor-settings' })
    })
  ])
})
