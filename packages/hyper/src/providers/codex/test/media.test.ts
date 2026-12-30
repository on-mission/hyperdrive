import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

const project = (frames: readonly unknown[]) => {
  const provider = codex({ clientName: 'Hyper' })
  const incarnation = 'media' as Incarnation
  const connection = 'stdio#0' as ConnectionId
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: { thread: 'thread', settings: {} }
  })
  return frames.flatMap((frame, seq) => {
    const entry: RecordEntry = {
      kind: 'bytes',
      dir: 'in',
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const context: FoldContext = {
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
    return provider.agent.fold
      .apply(state, entry, context)
      .out.flatMap(output => (output.type === 'event' ? [output.event] : []))
  })
}

const cases = [
  {
    name: 'view image',
    item: { type: 'imageView', id: 'image-1', path: '/work/plot.png' },
    start: {
      name: 'imageView',
      input: '/work/plot.png',
      subject: '/work/plot.png'
    },
    end: {
      status: 'completed',
      subject: '/work/plot.png',
      images: [{ path: '/work/plot.png' }]
    }
  },
  {
    name: 'generate image',
    item: {
      type: 'imageGeneration',
      id: 'image-1',
      status: 'completed',
      savedPath: '/work/new.png',
      revisedPrompt: 'a tree',
      failure: null
    },
    start: { name: 'imageGeneration', input: 'a tree' },
    end: {
      status: 'completed',
      images: [{ path: '/work/new.png', prompt: 'a tree' }]
    }
  }
]
test.each(cases)('$name matches direct media events', ({
  item,
  start,
  end
}) => {
  const events = project(
    ['item/started', 'item/completed'].map(method => ({
      method,
      params: { threadId: 'thread', turnId: 'turn', item }
    }))
  )
  expect(events).toEqual([
    {
      type: 'tool.started',
      toolCallId: 'image-1',
      itemId: 'image-1',
      kind: 'other',
      turnId: 'turn',
      ...start
    },
    {
      type: 'tool.completed',
      toolCallId: 'image-1',
      itemId: 'image-1',
      output: '',
      turnId: 'turn',
      ...end
    }
  ])
})

test('replay preserves large command output, a diff and inline image data', () => {
  const output = 'command stdout\n'.repeat(10_000)
  const diff = `diff --git a/test b/test\n--- a/test\n+++ b/test\n@@ -1 +1 @@\n-old\n+${'x'.repeat(80_000)}\n`
  const data = Buffer.alloc(1_050_000, 17).toString('base64')
  const command = {
    id: 'command',
    type: 'commandExecution',
    command: 'print fixture',
    status: 'inProgress',
    processId: null,
    exitCode: null,
    aggregatedOutput: ''
  }
  const item = (method: string, value: unknown) => ({
    method,
    params: { threadId: 'thread', turnId: 'turn', item: value }
  })
  const frames = [
    item('item/started', command),
    {
      method: 'item/commandExecution/outputDelta',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        itemId: command.id,
        delta: output
      }
    },
    item('item/completed', { ...command, status: 'completed', exitCode: 0 }),
    item('item/completed', {
      id: 'file',
      type: 'fileChange',
      status: 'completed',
      changes: [{ path: 'test', kind: { type: 'update' }, diff }]
    }),
    item('item/completed', {
      id: 'preview',
      type: 'dynamicToolCall',
      tool: 'preview',
      arguments: {},
      success: true,
      status: 'completed',
      contentItems: [
        { type: 'inputImage', imageUrl: `data:image/png;base64,${data}` },
        { type: 'inputImage', imageUrl: 'data:image/svg+xml;base64,AAAA' }
      ]
    })
  ]
  const events = project(frames)
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'command',
      output
    })
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'file',
      changes: [{ path: 'test', kind: 'update', diff }]
    })
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'preview',
      images: [
        { data, mediaType: 'image/png' },
        { url: 'data:image/svg+xml;base64,AAAA' }
      ]
    })
  )
  expect(project(frames)).toEqual(events)
})
