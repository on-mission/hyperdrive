import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, StartInput } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/**
 * The settings table: every start input set at once, and where each one
 * arrives on a new start, a resume and a settings change. Each row names the
 * input, the agy frame it must reach, and the value it must carry.
 */

const incarnation = 'settings' as Incarnation
const connection = 'stdio#0' as ConnectionId
const folder = '/tmp/antigravity-settings'

const all = {
  nodeBinary: process.execPath,
  folder,
  sessionId: 'live' as SessionId,
  incarnation,
  tools: { tools: [], hash: '' },
  settings: {
    model: 'gemini-4-carbon',
    settings: { effort: 'high', permission: 'accept-edits' },
    appendSystemPrompt: 'Be brief.',
    publicMcpServers: [
      {
        name: 'docs',
        command: 'node',
        args: ['docs.mjs'],
        env: { B: '2', A: '1' }
      }
    ]
  }
}

const frames = (list: readonly unknown[], seq: number) => {
  const entry: RecordEntry = {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(list.map(item => `${JSON.stringify(item)}\n`).join('')),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  }
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq,
      byteOffset
    })
  }
  return { entry, ctx }
}

/** The JSON record of every send in an output, by action id. */
const sends = (out: readonly FoldOutput<Body>[]) =>
  Object.fromEntries(
    out.flatMap(item =>
      item.type === 'send'
        ? [[item.actionId, JSON.parse(Buffer.from(item.bytes).toString())]]
        : []
    )
  ) as Record<string, { method?: string; params?: unknown }>

/** Runs the start through agy's replies and returns every output in order. */
const startThrough = (input: StartInput<Body>) => {
  const provider = antigravity({ clientName: 'Hyper test' })
  const first = provider.agent.fold.initial(input)
  const out: FoldOutput<Body>[] = [...first.out]
  let state = first.state
  const replies: unknown[] = [
    {
      jsonrpc: '2.0',
      id: 'initialize',
      result: { agentCapabilities: { sessionCapabilities: { resume: {} } } }
    },
    input.mode === 'resume'
      ? { jsonrpc: '2.0', id: 'session/resume', result: {} }
      : input.mode === 'fork'
        ? {
            jsonrpc: '2.0',
            id: 'session/fork',
            result: { sessionId: 'vendor-2' }
          }
        : {
            jsonrpc: '2.0',
            id: 'session/new',
            result: { sessionId: 'vendor-1' }
          },
    { jsonrpc: '2.0', id: 'session/set_model', result: {} },
    { jsonrpc: '2.0', id: 'session/set_mode', result: {} }
  ]
  for (const [seq, reply] of replies.entries()) {
    const sent = out.filter(item => item.type === 'send').length
    if (seq > 0 && sent < seq) break
    const frame = frames([reply], seq)
    const step = provider.agent.fold.apply(state, frame.entry, frame.ctx)
    state = step.state
    out.push(...step.out)
  }
  return { provider, out, state }
}

test('a new start arrives: folder, model with effort, mode, consumer servers and the appended prompt', async () => {
  const provider = antigravity({
    clientName: 'Hyper test',
    executable: process.execPath
  })
  const spec = await provider.agent.launchSpec({ ...all, mode: 'new' })
  expect(spec.cwd).toBe(folder)
  expect(spec.args).toEqual(['acp'])
  const { out } = startThrough({ ...all, mode: 'new' })
  const sent = sends(out)
  expect(sent['session/new']).toEqual({
    jsonrpc: '2.0',
    id: 'session/new',
    method: 'session/new',
    params: {
      cwd: folder,
      mcpServers: [
        {
          name: 'docs',
          command: 'node',
          args: ['docs.mjs'],
          env: [
            { name: 'A', value: '1' },
            { name: 'B', value: '2' }
          ]
        }
      ],
      _meta: { antigravity: { systemPrompt: { append: 'Be brief.' } } }
    }
  })
  expect(sent['session/set_model']?.params).toEqual({
    sessionId: 'vendor-1',
    modelId: 'gemini-4-carbon-high'
  })
  expect(sent['session/set_mode']?.params).toEqual({
    sessionId: 'vendor-1',
    modeId: 'acceptEdits'.length ? 'accept-edits' : ''
  })
  expect(out).toContainEqual({
    type: 'vendor-session',
    resume: { vendorSessionId: 'vendor-1' }
  })
})

test('a resume arrives the same way: the same servers and prompt on session/resume, then the model and mode', () => {
  const { out } = startThrough({
    ...all,
    mode: 'resume',
    body: null,
    resume: { vendorSessionId: 'vendor-9' }
  })
  const sent = sends(out)
  // The first reopen is one action, under the id it had when it was a load.
  expect(sent['session/load']?.method).toBe('session/resume')
  expect(sent['session/load']?.params).toEqual({
    sessionId: 'vendor-9',
    cwd: folder,
    mcpServers: [
      {
        name: 'docs',
        command: 'node',
        args: ['docs.mjs'],
        env: [
          { name: 'A', value: '1' },
          { name: 'B', value: '2' }
        ]
      }
    ],
    _meta: { antigravity: { systemPrompt: { append: 'Be brief.' } } }
  })
  expect(sent['session/set_model']?.params).toEqual({
    sessionId: 'vendor-9',
    modelId: 'gemini-4-carbon-high'
  })
  expect(sent['session/set_mode']?.params).toEqual({
    sessionId: 'vendor-9',
    modeId: 'accept-edits'
  })
})

test('a settings change is sent to agy, and reported only once agy confirms it', () => {
  const { provider, state, out } = startThrough({ ...all, mode: 'new' })
  expect(out).toContainEqual({
    type: 'vendor-session',
    resume: { vendorSessionId: 'vendor-1' }
  })
  const change = provider.agent.driver.encode(
    state,
    {
      type: 'set-model',
      settings: {
        model: 'gemini-4-carbon',
        settings: { effort: 'low', permission: 'accept-edits' }
      }
    },
    'c1'
  )
  const [note] = change as readonly {
    note: { settings: { settings: { effort: string } } }
  }[]
  expect(note?.note.settings.settings.effort).toBe('low')
  const record = JSON.stringify({
    type: 'command-note',
    commandId: 'c1',
    note: note!.note
  })
  const entry: RecordEntry = {
    kind: 'note',
    opId: 'note/c1',
    bytes: Buffer.from(record),
    stamp: { seq: 50, wallMs: 50, monoMs: 50, formatVersion: 1 }
  } as RecordEntry
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: 'note',
      dir: 'note',
      seq: 50,
      byteOffset
    })
  }
  const sent = provider.agent.fold.apply(state, entry, ctx)
  expect(sends(sent.out)).toMatchObject({
    'settings/c1/model': { params: { modelId: 'gemini-4-carbon-low' } }
  })
  expect(sent.out.some(item => item.type === 'settings-result')).toBe(false)
  const confirmed = frames(
    [{ jsonrpc: '2.0', id: 'settings/c1/model', result: {} }],
    51
  )
  const done = provider.agent.fold.apply(
    sent.state,
    confirmed.entry,
    confirmed.ctx
  )
  expect(done.out).toContainEqual({
    type: 'settings-result',
    commandId: 'c1',
    result: {
      kind: 'applied',
      reported: {
        model: 'gemini-4-carbon',
        settings: { effort: 'low', permission: 'accept-edits' }
      }
    }
  })
})

test("agy refusing a settings change is the refusal, with agy's own error", () => {
  const { provider, state } = startThrough({ ...all, mode: 'new' })
  const entry: RecordEntry = {
    kind: 'note',
    opId: 'note/c2',
    bytes: Buffer.from(
      JSON.stringify({
        type: 'command-note',
        commandId: 'c2',
        note: {
          type: 'antigravity-settings',
          settings: {
            model: 'gemini-4-carbon',
            settings: { effort: 'low', permission: 'accept-edits' }
          }
        }
      })
    ),
    stamp: { seq: 60, wallMs: 60, monoMs: 60, formatVersion: 1 }
  } as RecordEntry
  const ctx: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: 'note',
      dir: 'note',
      seq: 60,
      byteOffset
    })
  }
  const sent = provider.agent.fold.apply(state, entry, ctx)
  const refused = frames(
    [
      {
        jsonrpc: '2.0',
        id: 'settings/c2/model',
        error: { code: -32602, message: 'Model unavailable.' }
      }
    ],
    61
  )
  const done = provider.agent.fold.apply(sent.state, refused.entry, refused.ctx)
  expect(done.out).toContainEqual({
    type: 'settings-result',
    commandId: 'c2',
    result: {
      kind: 'refused',
      error: { code: -32602, message: 'Model unavailable.' },
      failure: {
        code: 'antigravity-settings-refused',
        detail: { vendorCode: -32602 },
        kind: 'other',
        provider: 'antigravity',
        sessionId: 'live',
        vendorCode: -32602,
        message: 'Model unavailable.',
        raw: { code: -32602, message: 'Model unavailable.' }
      }
    }
  })
})

test('a permission change agy can make live is sent as a mode; one that needs a launch flag asks for a restart', () => {
  const { provider, state } = startThrough({ ...all, mode: 'new' })
  // accept-edits to supervised needs only a mode change: no restart.
  const live = provider.agent.driver.encode(
    state,
    { type: 'set-model', settings: { settings: { permission: 'supervised' } } },
    'c3'
  )
  expect(live).toEqual([expect.objectContaining({ note: expect.any(Object) })])
  // accept-edits to Full access needs the skip flag: the agent restarts.
  expect(
    provider.agent.driver.encode(
      state,
      { type: 'set-model', settings: { settings: { permission: 'full' } } },
      'c4'
    )
  ).toMatchObject({ refused: { code: 'restart-required' } })
})

test('a fork arrives the same way: session/fork from the source, with the same servers and prompt, then the model and mode', () => {
  const { out } = startThrough({
    ...all,
    mode: 'fork',
    source: { vendorSessionId: 'source-7' },
    point: { kind: 'latest' },
    ephemeral: false
  })
  const sent = sends(out)
  expect(sent['session/fork']?.params).toEqual({
    sessionId: 'source-7',
    cwd: folder,
    mcpServers: [
      {
        name: 'docs',
        command: 'node',
        args: ['docs.mjs'],
        env: [
          { name: 'A', value: '1' },
          { name: 'B', value: '2' }
        ]
      }
    ],
    _meta: { antigravity: { systemPrompt: { append: 'Be brief.' } } }
  })
  expect(sent['session/set_model']?.params).toEqual({
    sessionId: 'vendor-2',
    modelId: 'gemini-4-carbon-high'
  })
  expect(sent['session/set_mode']?.params).toEqual({
    sessionId: 'vendor-2',
    modeId: 'accept-edits'
  })
  expect(out).toContainEqual({
    type: 'vendor-session',
    resume: { vendorSessionId: 'vendor-2' }
  })
})

test('an unlisted mode is sent to agy and the harness refusal is preserved', () => {
  const planned = startThrough({
    ...all,
    mode: 'new',
    settings: {
      ...all.settings,
      settings: { interaction: 'plan', permission: 'accept-edits' }
    }
  })
  expect(sends(planned.out)['session/set_mode']?.params).toEqual({
    sessionId: 'vendor-1',
    modeId: 'plan'
  })
  const provider = antigravity({ clientName: 'Hyper test' })
  const first = provider.agent.fold.initial({
    ...all,
    mode: 'new',
    settings: { ...all.settings, settings: { interaction: 'plan' } }
  })
  const init = frames([{ jsonrpc: '2.0', id: 'initialize', result: {} }], 0)
  const asked = provider.agent.fold.apply(first.state, init.entry, init.ctx)
  const created = frames(
    [
      {
        jsonrpc: '2.0',
        id: 'session/new',
        result: {
          sessionId: 'vendor-1',
          modes: { availableModes: [{ id: 'default' }] }
        }
      }
    ],
    1
  )
  const opened = provider.agent.fold.apply(
    asked.state,
    created.entry,
    created.ctx
  )
  const model = frames(
    [{ jsonrpc: '2.0', id: 'session/set_model', result: {} }],
    2
  )
  const mode = provider.agent.fold.apply(opened.state, model.entry, model.ctx)
  expect(sends(mode.out)['session/set_mode']?.params).toMatchObject({
    modeId: 'plan'
  })
  const error = { code: -32602, message: 'Mode plan is not available.' }
  const refused = frames([{ jsonrpc: '2.0', id: 'session/set_mode', error }], 3)
  expect(
    provider.agent.fold.apply(mode.state, refused.entry, refused.ctx).out
  ).toContainEqual(
    expect.objectContaining({
      type: 'problem',
      failure: expect.objectContaining({ message: error.message, raw: error })
    })
  )
})

test.each([
  'new',
  'resume',
  'change'
] as const)('an early default model update cannot replace the pending %s selection', phase => {
  const provider = antigravity({ clientName: 'Hyper test' })
  const requested = phase === 'change' ? 'gemini-4-hydrogen' : 'gemini-4-carbon'
  let state =
    phase === 'change'
      ? startThrough({ ...all, mode: 'new' }).state
      : provider.agent.fold.initial(
          phase === 'resume'
            ? {
                ...all,
                mode: 'resume',
                body: null,
                resume: { vendorSessionId: 'vendor-1' }
              }
            : { ...all, mode: 'new' }
        ).state
  let seq = 10
  const apply = (frame: unknown) => {
    const { entry, ctx } = frames([frame], seq++)
    const folded = provider.agent.fold.apply(state, entry, ctx)
    state = folded.state
    return folded.out
  }
  const config = (model: string, effort: string) => ({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'vendor-1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          { id: 'model', currentValue: model },
          { id: 'thought_level', currentValue: effort }
        ]
      }
    }
  })
  const modelId =
    phase === 'change' ? 'settings/change/model' : 'session/set_model'
  let sent: readonly FoldOutput<Body>[]
  if (phase === 'change') {
    const { entry, ctx } = frames([], seq++)
    const folded = provider.agent.fold.apply(
      state,
      {
        kind: 'note',
        opId: 'note/change',
        stamp: entry.stamp,
        bytes: Buffer.from(
          JSON.stringify({
            type: 'command-note',
            commandId: 'change',
            note: {
              type: 'antigravity-settings',
              settings: {
                model: requested,
                settings: { effort: 'high', permission: 'accept-edits' }
              }
            }
          })
        )
      } as RecordEntry,
      ctx
    )
    state = folded.state
    sent = folded.out
  } else {
    apply({ jsonrpc: '2.0', id: 'initialize', result: {} })
    sent = apply({
      jsonrpc: '2.0',
      id: phase === 'resume' ? 'session/load' : 'session/new',
      result: { sessionId: 'vendor-1' }
    })
  }
  expect(sends(sent)[modelId]?.params).toMatchObject({
    modelId: `${requested}-high`
  })
  const early = apply(config('gemini-4-argon', 'medium'))
  expect(
    early.some(
      item =>
        item.type === 'settings-result' ||
        (item.type === 'event' && item.event.type === 'session.selection')
    )
  ).toBe(false)
  expect((state.change?.plan ?? state.plan)?.vendorModel).toBe(
    `${requested}-high`
  )
  apply({ jsonrpc: '2.0', id: modelId, result: {} })
  expect(
    apply(config(requested, 'high')).some(
      item => item.type === 'settings-result'
    )
  ).toBe(false)
  const actual = apply(config('gemini-4-argon', 'low'))
  expect(actual).toContainEqual(
    expect.objectContaining({
      type: 'settings-result',
      result: {
        kind: 'applied',
        reported: {
          model: 'gemini-4-argon',
          settings: expect.objectContaining({ effort: 'low' })
        }
      }
    })
  )
  expect(state.plan?.vendorModel).toBe('gemini-4-argon-low')
})

test('inherited question and helper settings leave Antigravity startup unchanged', async () => {
  const provider = antigravity({
    clientName: 'Hyper test',
    executable: process.execPath
  })
  const input = { ...all, mode: 'new' as const }
  const inherited = {
    ...input,
    settings: {
      ...all.settings,
      vendorTools: { questions: 'off', helpers: 'off' }
    }
  }
  expect(await provider.agent.launchSpec(inherited)).toEqual(
    await provider.agent.launchSpec(input)
  )
  expect(sends(startThrough(inherited).out)).toEqual(
    sends(startThrough(input).out)
  )
})
