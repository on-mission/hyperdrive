import { expect, test } from 'vitest'
import type { SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import { cursor } from '../../providers/cursor/index.js'
import { providers } from '../providers.js'

type Cursor = ReturnType<typeof cursor>

const openFrame = (provider: Cursor) => {
  const initial = provider.agent.fold.initial({
    mode: 'new',
    nodeBinary: process.execPath,
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation: 'fixture' as Incarnation,
    settings: { folder: '/work', model: 'default' },
    tools: { hash: 'tools', tools: [] }
  })
  const sent = initial.out.find(item => item.type === 'send')
  if (sent?.type !== 'send') throw Error('missing open')
  return JSON.parse(Buffer.from(sent.bytes).toString())
}

test("the suite's Cursor isolation stays on its own provider", () => {
  const suite = providers['cursor']?.create('/data') as Cursor
  expect(openFrame(suite).harnessOptions).toEqual({
    local: { settingSources: [] }
  })
  // A provider made after the suite's has no list, so the worker's default applies.
  expect(openFrame(cursor({ clientName: 'Plain' })).harnessOptions).toEqual({})
})
