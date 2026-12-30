import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

const callId =
  'call-00000000-0000-4000-8000-000000000077-0\nfc_18e01cc2-6009-900f-81e6-16b0e55a6e0b_0'
const shell = {
  type: 'shell',
  args: { command: 'node wait.mjs 20 DONE-BB5810', timeout: 35000 }
}
const delta = (update: Record<string, unknown>) => ({
  kind: 'delta',
  onDelta: { update },
  commandId: 'shell'
})
// As recorded: Cursor announced the running call again with a new modelCallId.
const frames: readonly ['in' | 'out', unknown][] = [
  ['out', { kind: 'prompt', commandId: 'shell' }],
  [
    'in',
    delta({
      type: 'tool-call-started',
      callId,
      toolCall: shell,
      modelCallId: 'first-b39n'
    })
  ],
  ['in', delta({ type: 'tool-requests-listed', callCount: 1 })],
  [
    'in',
    delta({
      type: 'tool-call-started',
      callId,
      toolCall: shell,
      modelCallId: 'second-at59'
    })
  ],
  [
    'in',
    delta({
      type: 'shell-tool-call-delta',
      callId,
      modelCallId: 'second-at59',
      stream: 'stdout',
      content: 'DONE-BB5810\n'
    })
  ],
  [
    'in',
    delta({
      type: 'tool-call-completed',
      callId,
      toolCall: {
        ...shell,
        result: {
          status: 'success',
          value: { exitCode: 0, signal: '', stdout: 'DONE-BB5810\n' }
        }
      },
      modelCallId: 'second-at59'
    })
  ]
]

const common = {
  nodeBinary: process.execPath,
  folder: '/work',
  sessionId: 'session' as SessionId,
  incarnation,
  settings: {},
  tools: { hash: '', tools: [] }
}

/** The tool event types a fold emits for the recorded frames. */
const toolEvents = (
  initial: Parameters<ReturnType<typeof cursor>['agent']['fold']['initial']>[0],
  sent: readonly ['in' | 'out', unknown][] = frames
): string[] => {
  const { fold } = cursor({ clientName: 'Hyper' }).agent
  let { state } = fold.initial(initial)
  const types: string[] = []
  for (const [index, [dir, frame]] of sent.entries()) {
    const seq = index + 1
    const result = fold.apply(
      state,
      {
        kind: 'bytes',
        dir,
        connection: stdio,
        opId: null,
        bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
        stamp: { seq, formatVersion: 1, monoMs: seq, wallMs: seq }
      },
      {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection: stdio,
          dir,
          seq,
          byteOffset
        })
      }
    )
    state = result.state
    for (const output of result.out)
      if (output.type === 'event' && output.event.type.startsWith('tool.'))
        types.push(output.event.type)
  }
  return types
}

test.each([
  { host: 'the first host', initial: { ...common, mode: 'new' as const } },
  {
    host: 'a host that takes over and replays the turn',
    initial: {
      ...common,
      mode: 'continue' as const,
      body: {
        agentId: 'agent-1',
        settings: {},
        tools: [],
        modelId: 'composer-2.5',
        context: null
      }
    }
  }
])('a running call Cursor announces again starts once for $host', ({
  initial
}) => {
  expect(toolEvents(initial)).toEqual([
    'tool.started',
    'tool.output',
    'tool.completed'
  ])
})

test("a host tool's callback folded before its tool-call-started keeps its one start", () => {
  const hostCall = 'host-call-1'
  const echo = {
    name: 'echo',
    description: 'Echo',
    inputSchema: { type: 'object' },
    schemaVersion: 1
  }
  // The SDK's execute() and its delta stream are not ordered.
  expect(
    toolEvents({ ...common, mode: 'new', tools: { hash: '', tools: [echo] } }, [
      ['out', { kind: 'prompt', commandId: 'shell' }],
      [
        'in',
        {
          kind: 'callback',
          id: 'callback-1',
          name: 'host-tool',
          input: { tool: 'echo', input: {}, toolCallId: hostCall }
        }
      ],
      [
        'in',
        delta({
          type: 'tool-call-started',
          callId: hostCall,
          toolCall: {
            type: 'mcp',
            args: { providerIdentifier: 'custom-user-tools', toolName: 'echo' }
          }
        })
      ]
    ])
  ).toEqual(['tool.started'])
})
