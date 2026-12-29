import { expect, test } from 'vitest'
import { logEntrySchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, Incarnation } from '../../../keeper/record.js'
import { grok } from '../index.js'

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })

// Grok 1.0.116's frames, with ids, paths and the hook list shortened. The
// first came while the session opened, the second after the folder was
// trusted.
const annotation = {
  sessionUpdate: 'hook_annotation',
  message: 'Hooks loaded with 1 error. See /hooks or grok inspect.',
  kind: 'load_errors'
}
const changed = {
  sessionUpdate: 'hooks_changed',
  hooks: [
    {
      name: 'plugin/stripe/hooks:session_start[0].hooks[0]',
      event: 'session_start',
      handlerType: 'command',
      matcher: 'startup',
      command: 'node',
      url: null,
      timeoutMs: 10000,
      sourceDir: '/home/person/.claude/plugins/stripe/hooks',
      disabled: false,
      pinned: false,
      removable: false
    }
  ],
  project_trusted: true,
  load_errors: ["plugin stripe: skipped unsupported event 'PostToolBatch'"]
}

const fold = (update: Record<string, unknown>) => {
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/work',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' },
    body: {
      sessionId: 'vendor-1',
      endedTurnId: null,
      socket: { decoders: {}, calls: {} }
    }
  })
  const frame = {
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: { sessionId: 'vendor-1', update }
  }
  const { out } = provider.agent.fold.apply(
    state,
    {
      kind: 'bytes',
      dir: 'in',
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 }
    },
    {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: 'in',
        seq: 1,
        byteOffset
      })
    }
  )
  expect(out).toContainEqual(expect.objectContaining({ type: 'raw', frame }))
  return out.flatMap(item => (item.type === 'event' ? [item.event] : []))
}

test("a hook annotation keeps Grok's sentence and its kind", () => {
  expect(fold(annotation)).toEqual([
    {
      type: 'notice',
      message: annotation.message,
      vendorKind: 'load_errors'
    }
  ])
})

test("changed hooks pass on Grok's list of load errors", () => {
  const [notice, ...rest] = fold(changed)
  expect(rest).toEqual([])
  expect(notice).toEqual({
    type: 'notice',
    message: changed.load_errors[0],
    vendorKind: 'hooks_changed',
    errors: changed.load_errors
  })
  // The saved log keeps the new fields.
  expect(
    logEntrySchema.parse({
      id: 'entry',
      sessionId: 'live',
      formatVersion: 1,
      at: 1,
      ...notice
    })
  ).toMatchObject({
    vendorKind: 'hooks_changed',
    errors: changed.load_errors
  })
  const clean = {
    type: 'notice',
    message: 'hooks_changed',
    vendorKind: 'hooks_changed',
    errors: []
  }
  const { load_errors: _listed, ...omitted } = changed
  expect(fold(omitted)).toEqual([clean])
  expect(fold({ ...changed, load_errors: [] })).toEqual([clean])
  expect(
    logEntrySchema.parse({
      id: 'entry',
      sessionId: 'live',
      formatVersion: 1,
      at: 1,
      ...clean
    })
  ).toMatchObject(clean)
})
