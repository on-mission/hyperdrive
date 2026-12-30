import { expect, test } from 'vitest'
import type { DeclaredToolSet, SessionId } from '../../../events/values.js'
import type { ConnectionId, MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('Cursor keeps the current prompt tools and uses the changed set on the next prompt', () => {
  const provider = cursor({ clientName: 'Hyper' })
  const state = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'model' },
    tools: {
      hash: 'old',
      tools: [
        {
          id: 'old-variant',
          name: 'old',
          description: 'Old',
          inputSchema: { type: 'object' },
          schemaVersion: 1
        }
      ]
    }
  }).state
  state.turn = 'running'
  const target = {
    hash: 'new',
    tools: [
      {
        id: 'new-variant',
        name: 'new',
        description: 'New',
        inputSchema: { type: 'object' },
        schemaVersion: 1
      }
    ]
  }
  const encoded = provider.agent.driver.encode(
    state,
    { type: 'set-host-tools', tools: target },
    'change'
  )
  if (
    !Array.isArray(encoded) ||
    encoded[0] === undefined ||
    !('note' in encoded[0])
  )
    throw Error('missing note')
  const keeper = new FakeKeeper()
  const feed = (dir: 'in' | 'out' | 'note', value: unknown) => {
    keeper.inbound(`${JSON.stringify(value)}\n`)
    const last = keeper.record.at(-1)
    if (last?.kind !== 'bytes') throw Error('missing')
    const entry =
      dir === 'note'
        ? {
            kind: 'note' as const,
            stamp: last.stamp,
            opId: 'change',
            bytes: last.bytes
          }
        : { ...last, dir }
    return provider.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: dir === 'note' ? 'note' : ('stdio#0' as ConnectionId),
          dir,
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
  }
  expect(
    feed('note', {
      type: 'command-note',
      commandId: 'change',
      note: encoded[0].note
    })
  ).toContainEqual({
    type: 'host-tools-result',
    commandId: 'change',
    tools: target,
    result: { kind: 'applied' }
  })
  expect(state.tools.map(tool => tool.name)).toEqual(['old'])
  expect(state.nextTools?.map(tool => tool.name)).toEqual(['new'])
  const oldDuringTurn = feed('in', {
    kind: 'callback',
    id: 'old-callback',
    name: 'host-tool',
    input: { tool: 'old', input: {} }
  }).find(item => item.type === 'request-opened')
  expect(oldDuringTurn).toMatchObject({
    what: { kind: 'tool-call', tool: 'old', toolId: 'old-variant' }
  })
  if (
    oldDuringTurn?.type !== 'request-opened' ||
    oldDuringTurn.what.kind !== 'tool-call'
  )
    throw Error('missing old call')
  expect(oldDuringTurn.what.available).not.toBe(false)
  const steer = provider.agent.driver.encode(
    state,
    { type: 'steer', text: 'hello' },
    'steer'
  )
  if (!Array.isArray(steer) || steer[0] === undefined || !('bytes' in steer[0]))
    throw Error('missing steer')
  expect(JSON.parse(Buffer.from(steer[0].bytes).toString()).kind).toBe('steer')
  expect(state.tools.map(tool => tool.name)).toEqual(['old'])
  state.turn = null
  state.opened = true
  const prompt = provider.agent.driver.encode(
    state,
    { type: 'prompt', text: 'next' },
    'next'
  )
  if (
    !Array.isArray(prompt) ||
    prompt[0] === undefined ||
    !('bytes' in prompt[0])
  )
    throw Error('missing prompt')
  const frame = JSON.parse(Buffer.from(prompt[0].bytes).toString())
  expect(frame.host.tools.map((tool: { name: string }) => tool.name)).toEqual([
    'new'
  ])
  feed('out', frame)
  expect(state.tools.map(tool => tool.name)).toEqual(['new'])
  expect(state.nextTools).toBeNull()
  const oldAfter = feed('in', {
    kind: 'callback',
    id: 'late-callback',
    name: 'host-tool',
    input: { tool: 'old', input: {} }
  }).find(item => item.type === 'request-opened')
  expect(oldAfter).toMatchObject({
    what: { kind: 'tool-call', tool: 'old', available: false }
  })
  // Same model-facing name, with a different variant for the next prompt.
  state.turn = 'variant-turn'
  state.tools = [
    {
      name: 'shared',
      description: 'Before',
      schemaVersion: 1,
      inputSchema: { type: 'object' }
    }
  ]
  state.nextTools = [
    {
      id: 'after',
      name: 'shared',
      description: 'After',
      schemaVersion: 1,
      inputSchema: { type: 'object' }
    }
  ]
  const before = feed('in', {
    kind: 'callback',
    id: 'before',
    name: 'host-tool',
    input: { tool: 'shared', input: {} }
  })
  expect(before).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: expect.objectContaining({ tool: 'shared', toolId: 'shared' })
    })
  )
  state.turn = null
  const next = provider.agent.driver.encode(
    state,
    { type: 'prompt', text: 'next variant' },
    'next-variant'
  )
  if (!Array.isArray(next) || next[0] === undefined || !('bytes' in next[0]))
    throw Error('missing prompt')
  feed('out', JSON.parse(Buffer.from(next[0].bytes).toString()))
  const after = feed('in', {
    kind: 'callback',
    id: 'after',
    name: 'host-tool',
    input: { tool: 'shared', input: {} }
  })
  expect(after).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: expect.objectContaining({ tool: 'shared', toolId: 'after' })
    })
  )
})

test('Cursor keeps serving the current MCP tools through goal continuation and compaction', () => {
  const { fold } = cursor({ clientName: 'Hyper' }).agent
  const tools = (name: string): DeclaredToolSet => ({
    name: 'app',
    hash: name,
    tools: [
      {
        name,
        description: name,
        schemaVersion: 1,
        inputSchema: { type: 'object' }
      }
    ]
  })
  const { state } = fold.initial({
    mode: 'new',
    nodeBinary: process.execPath,
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    socketRoot: '/tmp',
    tools: tools('old')
  })
  const keeper = new FakeKeeper()
  const feed = (dir: 'in' | 'out' | 'note', frame: unknown, socket = false) => {
    const connection = (socket ? 'hyper-tools#1' : 'stdio#0') as ConnectionId
    keeper.inbound(`${JSON.stringify(frame)}\n`, true, connection)
    const last = keeper.record.at(-1)
    if (last?.kind !== 'bytes') throw Error('missing frame')
    const entry =
      dir === 'note'
        ? {
            kind: 'note' as const,
            stamp: last.stamp,
            opId: 'change',
            bytes: last.bytes
          }
        : { ...last, dir }
    return fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: dir === 'note' ? 'note' : connection,
        dir,
        seq: entry.stamp.seq,
        byteOffset
      })
    }).out
  }
  const call = (id: number, name: string) =>
    feed(
      'in',
      {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: {} }
      },
      true
    )
  const list = (id: number) => {
    const reply = feed(
      'in',
      { jsonrpc: '2.0', id, method: 'tools/list' },
      true
    ).find(item => item.type === 'send')
    if (reply === undefined) throw Error('missing tools/list reply')
    return JSON.parse(Buffer.from(reply.bytes).toString()).result.tools
  }
  const delta = (update: object) =>
    feed('in', { kind: 'delta', commandId: 'first', onDelta: { update } })
  feed('out', { kind: 'prompt', commandId: 'first' })
  feed('note', {
    type: 'command-note',
    commandId: 'change',
    note: { type: 'cursor-host-tools', tools: tools('new') }
  })
  delta({ type: 'turn-ended' })
  expect(
    delta({
      type: 'user-message-appended',
      userMessage: {
        type: 'user_message',
        text: '<system_notification source="goal">\nContinue the goal.'
      }
    })
  ).toContainEqual(
    expect.objectContaining({
      type: 'turn-started',
      turnId: 'first/vendor-1'
    })
  )
  expect(call(1, 'old')).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: expect.objectContaining({ kind: 'tool-call', tool: 'old' })
    })
  )
  const early = call(2, 'new').find(item => item.type === 'send')
  expect(
    early && JSON.parse(Buffer.from(early.bytes).toString())
  ).toMatchObject({
    error: { message: 'Unknown tool: new' }
  })
  feed('in', { kind: 'turn-finished', status: 'finished' })
  feed('note', {
    type: 'command-note',
    commandId: 'compact',
    note: { type: 'cursor-summarize' }
  })
  feed('out', { kind: 'summarize', commandId: 'compact' })
  expect(list(3)).toMatchObject([{ name: 'old' }])
  feed('in', { kind: 'summarize-started', commandId: 'compact' })
  expect(list(4)).toMatchObject([{ name: 'old' }])
  feed('in', { kind: 'turn-finished', status: 'finished' })
  feed('out', { kind: 'prompt', commandId: 'next' })
  expect(call(5, 'new')).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: expect.objectContaining({ kind: 'tool-call', tool: 'new' })
    })
  )
  const stale = call(6, 'old').find(item => item.type === 'send')
  expect(
    stale && JSON.parse(Buffer.from(stale.bytes).toString())
  ).toMatchObject({
    error: { message: 'Unknown tool: old' }
  })
})

test('a completed Cursor turn saves the next prompt tools in the legacy body', () => {
  const provider = cursor({ clientName: 'Hyper' })
  const state = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: { model: 'model' },
    tools: {
      hash: 'old',
      tools: [
        {
          name: 'old',
          description: 'Old',
          inputSchema: { type: 'object' },
          schemaVersion: 1
        }
      ]
    }
  }).state
  state.turn = 'running'
  state.nextTools = [
    {
      name: 'new',
      description: 'New',
      inputSchema: { type: 'object' },
      schemaVersion: 1
    }
  ]
  const keeper = new FakeKeeper()
  keeper.inbound(
    `${JSON.stringify({ kind: 'turn-finished', status: 'finished' })}\n`
  )
  const entry = keeper.record.at(-1)
  if (entry?.kind !== 'bytes') throw Error('missing frame')
  const out = provider.agent.fold.apply(state, entry, {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset =>
      ({
        incarnation,
        connection: 'stdio#0' as ConnectionId,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      }) satisfies MessageAnchor
  }).out
  const end = out.find(item => item.type === 'turn-ended' && item.settled)
  if (end?.type !== 'turn-ended' || !end.settled)
    throw Error('missing settled end')
  expect(end.body.tools.map(tool => tool.name)).toEqual(['new'])
  expect(end.body.currentTools?.map(tool => tool.name)).toEqual(['old'])
})

test.skipIf(process.env['HYPER_C955_ARCHIVE'] === undefined)(
  'archived c955 Cursor reads changed tools after a mid-turn update',
  async () => {
    const { join } = await import('node:path')
    const { pathToFileURL } = await import('node:url')
    const archive = process.env['HYPER_C955_ARCHIVE']
    if (archive === undefined) throw Error('missing archive')
    const oldModule = await import(
      pathToFileURL(
        join(archive, 'packages/hyper/dist/providers/cursor/index.js')
      ).href
    )
    const provider = cursor({ clientName: 'Hyper' })
    const start = {
      nodeBinary: process.execPath,
      folder: '/',
      sessionId: 'session' as SessionId,
      incarnation,
      settings: { model: 'composer-2.5' },
      tools: {
        hash: 'old',
        tools: [
          {
            name: 'old',
            description: 'Old',
            inputSchema: { type: 'object' },
            schemaVersion: 1
          }
        ]
      }
    }
    const state = provider.agent.fold.initial({ ...start, mode: 'new' }).state
    state.turn = 'running'
    state.nextTools = [
      {
        name: 'new',
        description: 'New',
        inputSchema: { type: 'object' },
        schemaVersion: 1
      }
    ]
    const keeper = new FakeKeeper()
    keeper.inbound(
      `${JSON.stringify({ kind: 'turn-finished', status: 'finished' })}\n`
    )
    const entry = keeper.record.at(-1)
    if (entry?.kind !== 'bytes') throw Error('missing frame')
    const out = provider.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: 'stdio#0' as ConnectionId,
          dir: 'in',
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
    const end = out.find(item => item.type === 'turn-ended' && item.settled)
    if (end?.type !== 'turn-ended' || !end.settled)
      throw Error('missing settled end')
    const continued = provider.agent.fold.initial({
      ...start,
      mode: 'continue',
      body: end.body
    }).state
    expect(continued.tools.map(tool => tool.name)).toEqual(['old'])
    expect(continued.nextTools?.map(tool => tool.name)).toEqual(['new'])
    const archived = oldModule.cursor().agent
    const oldState = archived.fold.initial({
      ...start,
      mode: 'continue',
      body: end.body
    }).state
    const writes = archived.driver.encode(
      oldState,
      { type: 'prompt', text: 'next' },
      'next'
    )
    if (
      !Array.isArray(writes) ||
      writes[0] === undefined ||
      !('bytes' in writes[0])
    )
      throw Error('missing archived prompt')
    expect(
      JSON.parse(Buffer.from(writes[0].bytes).toString()).host.tools.map(
        (tool: { name: string }) => tool.name
      )
    ).toEqual(['new'])
  }
)
