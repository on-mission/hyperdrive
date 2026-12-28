import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, expectTypeOf, test, vi } from 'vitest'
import { z } from 'zod'
import type { SessionId } from '../../events/values.js'
import type { KeeperHostOptions } from '../../host/host.js'
import type { RequestId } from '../../keeper/record.js'
import {
  configureTools,
  type HostToolCallOf,
  type HostTools,
  selectTools
} from '../tools.js'

const tool = {
  kind: 'tool-call',
  origin: { turnId: 'turn', helperId: null, caller: null },
  callId: 'call',
  tool: 'fixture',
  schemaVersion: 1,
  input: {}
} satisfies Parameters<NonNullable<KeeperHostOptions['runTool']>>[2]

test.each([
  undefined,
  50
])('only configured tool timeouts apply (%s)', async timeoutMs => {
  vi.useFakeTimers()
  try {
    const handler = Promise.withResolvers<{ text: string }>()
    const call = vi.fn(({ signal }: { signal: AbortSignal }) => {
      expect(signal.aborted).toBe(false)
      return handler.promise
    })
    const { run } = configureTools({
      name: 'test',
      tools: [{ name: 'fixture', description: 'Fixture', input: z.object({}) }],
      helpers: 'allow',
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      call
    })
    const result = run(
      'session' as SessionId,
      'request' as RequestId,
      tool,
      new AbortController().signal
    )
    await vi.advanceTimersByTimeAsync(125_000)
    const signal = call.mock.calls[0]?.[0].signal
    expect(signal?.aborted).toBe(timeoutMs !== undefined)
    if (timeoutMs !== undefined)
      await expect(result).resolves.toMatchObject({ failed: true })
    handler.resolve({ text: 'complete' })
    if (timeoutMs === undefined)
      await expect(result).resolves.toEqual({ text: 'complete', failed: false })
  } finally {
    vi.useRealTimers()
  }
})

test('passes tool errors and validation details to the agent', async () => {
  const message = 'The consumer threw its own message.\nDetails follow.'
  const inputSchema = z.object({ quantity: z.number() })
  const call = vi.fn(async () => {
    throw new Error(message)
  })
  const { run } = configureTools({
    name: 'test',
    tools: [{ name: 'fixture', description: 'Fixture', input: inputSchema }],
    helpers: 'allow',
    call
  })
  const invoke = (input: typeof tool.input) =>
    run(
      'session' as SessionId,
      'request' as RequestId,
      { ...tool, input },
      new AbortController().signal
    )
  await expect(invoke({})).resolves.toEqual({
    text: inputSchema.strict().safeParse({}).error?.message,
    failed: true
  })
  expect(call).not.toHaveBeenCalled()
  await expect(invoke({ quantity: 1 })).resolves.toEqual({
    text: message,
    failed: true
  })
})

test('selects and validates variants by id while the model sees one name', async () => {
  const calls: Array<{ tool: string; input: Record<string, unknown> }> = []
  const tools = configureTools({
    name: 'test',
    helpers: 'allow',
    tools: [
      {
        id: 'operator',
        name: 'preferences',
        description: 'Operator',
        input: z.object({ workspace: z.string() })
      },
      {
        id: 'worker',
        name: 'preferences',
        description: 'Worker',
        input: z.object({})
      }
    ],
    call: async input => {
      calls.push(input)
      return { text: input.tool }
    }
  })
  const operator = selectTools(tools.declarations, ['operator'])
  const worker = selectTools(tools.declarations, ['worker'])
  expect(operator.tools[0]).toMatchObject({
    id: 'operator',
    name: 'preferences'
  })
  expect(worker.tools[0]).toMatchObject({ id: 'worker', name: 'preferences' })
  expect(() => selectTools(tools.declarations, ['operator', 'worker'])).toThrow(
    /same name/
  )
  const invoke = (id: string, input: Record<string, string>) =>
    tools.run(
      'session' as SessionId,
      'request' as RequestId,
      { ...tool, tool: 'preferences', toolId: id, input },
      new AbortController().signal
    )
  await expect(invoke('operator', { workspace: 'x' })).resolves.toEqual({
    text: 'operator',
    failed: false
  })
  await expect(invoke('worker', {})).resolves.toEqual({
    text: 'worker',
    failed: false
  })
  expect(
    (
      await tools.run(
        'session' as SessionId,
        'request' as RequestId,
        { ...tool, tool: 'wrong', toolId: 'worker' },
        new AbortController().signal
      )
    ).failed
  ).toBe(true)
  expect((await invoke('worker', { workspace: 'x' })).failed).toBe(true)
  expect((await invoke('operator', {})).failed).toBe(true)
  expect(calls.map(({ tool }) => tool)).toEqual(['operator', 'worker'])
})

test('legacy declarations keep the exact old hash and remain selectable by name', async () => {
  const options = {
    name: 'test',
    helpers: 'allow',
    tools: [{ name: 'fixture', description: 'Fixture', input: z.object({}) }],
    call: async () => ({ text: 'ok' })
  } as const
  const { declarations } = configureTools(options)
  const oldBuild = process.env['HYPER_VARIANTS_OLD_BUILD']
  if (oldBuild !== undefined) {
    const oldTools = await import(
      pathToFileURL(join(oldBuild, 'packages/hyper/dist/manager/tools.js')).href
    )
    expect(oldTools.configureTools(options).declarations.hash).toBe(
      declarations.hash
    )
  }
  const old = createHash('sha256')
    .update(JSON.stringify({ name: 'test', tools: declarations.tools }))
    .digest('hex')
  expect(declarations.hash).toBe(old)
  expect(declarations.tools[0]).not.toHaveProperty('id')
  expect(selectTools(declarations, ['fixture'])).toEqual(declarations)
})

test('tool IDs narrow the handler input type', () => {
  const variants = [
    {
      id: 'operator',
      name: 'preferences',
      description: '',
      input: z.object({ workspace: z.string() })
    },
    { id: 'worker', name: 'preferences', description: '', input: z.object({}) }
  ] as const
  const handler: HostTools<typeof variants>['call'] = async call => {
    if (call.tool === 'operator') {
      const workspace: string = call.input.workspace
      return { text: workspace }
    }
    // @ts-expect-error a worker call has no workspace input
    const workspace = call.input.workspace
    return { text: String(workspace) }
  }
  expect(typeof handler).toBe('function')
})

test('per-tool timeout is selected by variant ID', async () => {
  vi.useFakeTimers()
  try {
    const gate = Promise.withResolvers<{ text: string }>()
    const configured = configureTools({
      name: 'test',
      helpers: 'allow',
      tools: [
        { id: 'short', name: 'same', description: '', input: z.object({}) },
        { id: 'long', name: 'same', description: '', input: z.object({}) }
      ],
      toolTimeoutsMs: { short: 10 },
      call: async () => gate.promise
    })
    const run = (id: string) =>
      configured.run(
        'session' as SessionId,
        'request' as RequestId,
        { ...tool, tool: 'same', toolId: id },
        new AbortController().signal
      )
    const short = run('short')
    const long = run('long')
    await vi.advanceTimersByTimeAsync(11)
    await expect(short).resolves.toMatchObject({ failed: true })
    gate.resolve({ text: 'ok' })
    await expect(long).resolves.toEqual({ text: 'ok', failed: false })
  } finally {
    vi.useRealTimers()
  }
})

test('optional IDs do not falsely narrow the handler tool', () => {
  type Input = z.ZodObject<{}>
  type Optional = HostToolCallOf<
    readonly [{ name: 'name'; id?: string; input: Input; description: string }]
  >
  type Literal = HostToolCallOf<
    readonly [
      { name: 'name'; id: 'variant'; input: Input; description: string }
    ]
  >
  type Implicit = HostToolCallOf<
    readonly [{ name: 'name'; input: Input; description: string }]
  >
  expectTypeOf<Optional['tool']>().toEqualTypeOf<string>()
  expectTypeOf<Literal['tool']>().toEqualTypeOf<'variant'>()
  expectTypeOf<Implicit['tool']>().toEqualTypeOf<'name'>()
})

test('reports a host tool that stays pending after Stop and when it settles', async () => {
  const reports: import('../public.js').Diagnostic[] = []
  const pending = Promise.withResolvers<{ text: string }>()
  const stopped = new AbortController()
  const { run } = configureTools(
    {
      name: 'test',
      tools: [{ name: 'fixture', description: 'Fixture', input: z.object({}) }],
      helpers: 'allow',
      call: () => pending.promise
    },
    diagnostic => reports.push(diagnostic),
    () => true
  )
  const result = run(
    'session' as SessionId,
    'request' as RequestId,
    tool,
    stopped.signal
  )
  stopped.abort()
  expect(reports).toEqual([
    {
      sessionId: 'session',
      message: 'Stop is waiting for host tool fixture to finish (callId=call)'
    }
  ])
  pending.resolve({ text: 'done' })
  await expect(result).resolves.toEqual({ text: 'done', failed: false })
  expect(reports).toHaveLength(2)
  expect(reports[1]).toMatchObject({
    sessionId: 'session',
    message: expect.stringMatching(
      /^Host tool fixture settled after Stop \(callId=call, elapsedMs=\d+\)$/
    )
  })
})

test('does not report Stop when an unrelated request aborts', async () => {
  const reports: import('../public.js').Diagnostic[] = []
  const pending = Promise.withResolvers<{ text: string }>()
  const controller = new AbortController()
  const { run } = configureTools(
    {
      name: 'test',
      tools: [{ name: 'fixture', description: 'Fixture', input: z.object({}) }],
      helpers: 'allow',
      call: () => pending.promise
    },
    diagnostic => reports.push(diagnostic)
  )
  const result = run(
    'session' as SessionId,
    'request' as RequestId,
    tool,
    controller.signal
  )
  controller.abort()
  pending.resolve({ text: 'done' })
  await result
  expect(reports).toEqual([])
})

test("a tool's permission reaches the declaration only as 'allow'; the default keeps today's declaration and hash", () => {
  const declare = (permission?: 'allow' | 'harness') =>
    configureTools({
      name: 'test',
      tools: [
        {
          name: 'fixture',
          description: 'Fixture',
          input: z.object({}),
          ...(permission === undefined ? {} : { permission })
        }
      ],
      helpers: 'allow',
      call: async () => ({ text: 'ok' })
    }).declarations
  const plain = declare()
  expect(plain.tools[0]).not.toHaveProperty('permission')
  expect(declare('harness')).toEqual(plain)
  const allowed = declare('allow')
  expect(allowed.tools[0]).toMatchObject({ permission: 'allow' })
  expect(allowed.hash).not.toBe(plain.hash)
  // Selecting tools for a session carries each tool's own value.
  expect(selectTools(allowed).tools[0]).toMatchObject({ permission: 'allow' })
})
