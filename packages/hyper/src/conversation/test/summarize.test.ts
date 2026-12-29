import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { TurnId } from '../../events/turn-id.js'
import { formatHandoff } from '../format-handoff.js'
import {
  formatSliceForPrompt,
  planSummary,
  type SummarizeRequest,
  summaryHandoff
} from '../summarize.js'
import { writeSummaryTranscript } from '../transcript.js'
import {
  entry,
  lateSteerBoundary,
  reassignedLateSteer,
  turns
} from './history-fixture.js'

test('both summary directions keep a reassigned late steer on its own turn', () => {
  const history = reassignedLateSteer()
  const up = planSummary(
    { sessionId: 'session-1', direction: 'up', at: { turnId: TurnId.nth(2) } },
    history,
    'binding'
  )
  expect(formatSliceForPrompt(up.slice)).not.toContain('late steer')
  expect(formatHandoff(up.keptParts).text.split('late steer')).toHaveLength(2)
  const down = planSummary(
    {
      sessionId: 'session-1',
      direction: 'down',
      at: { turnId: TurnId.nth(2) }
    },
    history,
    'binding'
  )
  expect(formatSliceForPrompt(down.slice).split('late steer')).toHaveLength(2)
  expect(down.collapsedEventIds).toContain('e50')
})

test('summary splits a steer-started third turn without losing the second turn answer', () => {
  const history = lateSteerBoundary()
  const up = planSummary(
    { sessionId: 'session-1', direction: 'up', at: { turnId: TurnId.nth(3) } },
    history,
    'binding'
  )
  expect(formatSliceForPrompt(up.slice)).toContain('answer 2')
  expect(formatSliceForPrompt(up.slice)).not.toContain('next turn steer')
  expect(up.collapsedEventIds).toContain('e12')
  const down = planSummary(
    {
      sessionId: 'session-1',
      direction: 'down',
      at: { turnId: TurnId.nth(3) }
    },
    history,
    'binding'
  )
  expect(formatSliceForPrompt(down.slice)).toContain('next turn steer')
  expect(formatSliceForPrompt(down.slice)).not.toContain('answer 2')
  expect(down.collapsedEventIds).not.toContain('e12')
})

const history = turns(['First', 'Second', 'Pivot', 'Fourth'])
const input: SummarizeRequest = {
  sessionId: 'session-1',
  direction: 'up',
  at: { messageId: 'message-3' }
}

test('summarize up preserves the pivot, and down collapses it', () => {
  expect(() =>
    planSummary({ ...input, at: { turnId: TurnId.nth(1) } }, history, 'binding')
  ).toThrow('There are no earlier turns above that message to summarize.')
  const up = planSummary(input, history, 'binding')
  expect(up.slice.collapsedTurns).toEqual({ from: 'T1', to: 'T2' })
  expect(formatHandoff(up.keptParts).text).toContain('user: Pivot')
  const upHandoff = summaryHandoff(input, up, 'Summary', null, false)
  expect(upHandoff.handoff.indexOf('[Summary of')).toBeLessThan(
    upHandoff.handoff.indexOf('[Turns]')
  )

  const downInput = { ...input, direction: 'down' } as const
  const down = planSummary(downInput, history, 'binding')
  expect(down.slice.collapsedTurns).toEqual({ from: 'T3', to: 'T4' })
  expect(down.keptLastItem).toHaveProperty('turn.vendorTurnId', 'vendor-2')
  expect(formatHandoff(down.keptParts).text).not.toContain('Pivot')
  const downHandoff = summaryHandoff(downInput, down, 'Summary', null, false)
  expect(downHandoff.handoff.indexOf('[Summary of')).toBeLessThan(
    downHandoff.handoff.indexOf('[Turns]')
  )
  expect(
    summaryHandoff(downInput, down, 'Summary', null, true).handoff
  ).toContain('[Turns]')
  expect(downHandoff.handoff).toMatch(
    /\n\[End of the earlier conversation\. The next message follows\.\]$/
  )
})

test('summary prompt and handoff preserve large turns, tool arguments and tool output', () => {
  const user = 'user text '.repeat(9_000)
  const assistant = 'answer '.repeat(15_000)
  const output = 'command output '.repeat(8_000)
  const log = turns([user, 'Pivot']).map(event =>
    event.type === 'text.completed' ? { ...event, text: assistant } : event
  )
  const plan = planSummary(
    { ...input, at: { turnId: TurnId.nth(2) } },
    log,
    'binding'
  )
  expect(formatSliceForPrompt(plan.slice)).toContain(user)
  expect(formatSliceForPrompt(plan.slice)).toContain(assistant)
  expect(
    summaryHandoff(input, plan, 'summary', null, false).composedText
  ).toContain('summary')
  const body = formatSliceForPrompt({
    ...plan.slice,
    turns: [
      {
        turnId: TurnId.nth(1),
        items: [
          {
            type: 'tool_call',
            turnId: TurnId.nth(1),
            toolCallId: 'tool',
            toolKind: 'command',
            toolName: 'output',
            args: { command: 'read example.txt' },
            files: [],
            status: 'completed',
            output
          }
        ]
      }
    ]
  })
  expect(body).toContain('Arguments: {"command":"read example.txt"}')
  expect(body).toContain(output)
})

test('writes private JSONL before promotion and safely repeats the same transcript path', async () => {
  const sessionDirectory = await mkdtemp(join(tmpdir(), 'hyper-summary-'))
  try {
    const plan = planSummary(input, history, 'binding')
    const transcript = {
      sessionDirectory,
      compactionId: 'compaction-1',
      collapsedTurns: plan.slice.collapsedTurns,
      lines: plan.transcriptLines
    }
    const path = await writeSummaryTranscript(transcript)
    expect(path).toBe(
      join(sessionDirectory, 'transcripts', 'compaction-1-T1-to-T2.jsonl')
    )
    if (process.platform !== 'win32')
      expect((await stat(path)).mode & 0o777).toBe(0o600)
    const content = await readFile(path, 'utf8')
    expect(content.endsWith('\n')).toBe(true)
    expect(
      content
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          turn: 'T1',
          type: 'user_message',
          text: 'First'
        }),
        expect.objectContaining({
          turn: 'T2',
          type: 'assistant_message',
          text: 'answer 2'
        })
      ])
    )
    expect(await writeSummaryTranscript(transcript)).toBe(path)
    await expect(
      writeSummaryTranscript({ ...transcript, lines: [] })
    ).rejects.toThrow('different contents')
    expect(await readFile(path, 'utf8')).toBe(content)
  } finally {
    await rm(sessionDirectory, { recursive: true, force: true })
  }
})

test('summary follows saved order through late items and turnless messages', () => {
  const log = turns(['First', 'Second', 'Pivot'])
  log.splice(
    2,
    0,
    entry('e40', {
      type: 'approval.requested',
      turnId: 'vendor-1',
      approvalId: 'a',
      subject: { kind: 'other', title: 'delete the build' },
      choices: []
    }),
    entry('e41', {
      type: 'message.user',
      turnId: 'vendor-1',
      messageId: 'restriction',
      text: 'only the cache',
      steer: true
    }),
    entry('e42', {
      type: 'approval.resolved',
      turnId: 'vendor-1',
      approvalId: 'a',
      outcome: 'approved',
      choiceId: 'yes'
    })
  )
  const pivot = log.findIndex(
    item => item.type === 'message.user' && item.messageId === 'message-3'
  )
  log.splice(
    pivot,
    0,
    entry('e43', {
      type: 'message.user',
      turnId: 'vendor-1',
      messageId: 'late',
      text: 'late steer',
      steer: true
    }),
    entry('e44', {
      type: 'text.completed',
      turnId: 'vendor-1',
      text: 'late answer'
    }),
    entry('e45', {
      type: 'message.user',
      messageId: 'turnless',
      text: 'still waiting',
      steer: true
    })
  )
  const plan = planSummary(
    { ...input, at: { turnId: TurnId.nth(3) } },
    log,
    'binding'
  )
  const prompt = formatSliceForPrompt(plan.slice)
  const fragments = [
    'delete the build',
    'only the cache',
    '"outcome":"approved"',
    'Second',
    'late steer',
    'late answer',
    'still waiting'
  ]
  let before = -1
  for (const fragment of fragments) {
    const at = prompt.indexOf(fragment)
    expect(at).toBeGreaterThan(before)
    before = at
  }
  expect(plan.slice.turns.map(run => run.turnId)).toEqual([
    'T1',
    'T2',
    'T1',
    null
  ])
  expect(plan.collapsedEventIds).toContain('e45')
  expect(plan.userMessages.map(message => message.text)).toContain('late steer')
  expect(plan.transcriptLines.map(line => line['entryId'])).toContain('e45')
})

test('a second summary uses the visible earlier summary and retains original turn ids', () => {
  const log = turns(['First', 'Second', 'Third', 'Fourth'])
  log.splice(
    2,
    0,
    entry('e40', {
      type: 'approval.requested',
      turnId: 'vendor-1',
      approvalId: 'a',
      subject: { kind: 'other', title: 'delete the build' },
      choices: []
    }),
    entry('e41', {
      type: 'message.user',
      turnId: 'vendor-1',
      messageId: 'restriction',
      text: 'only the cache',
      steer: true
    }),
    entry('e42', {
      type: 'approval.resolved',
      turnId: 'vendor-1',
      approvalId: 'a',
      outcome: 'approved',
      choiceId: 'yes'
    })
  )
  const beforeThird = log.findIndex(
    item => item.type === 'message.user' && item.messageId === 'message-3'
  )
  log.splice(
    beforeThird,
    0,
    entry('e43', {
      type: 'message.user',
      turnId: 'vendor-1',
      messageId: 'late',
      text: 'late steer',
      steer: true
    })
  )
  const first = planSummary(
    { ...input, at: { turnId: TurnId.nth(3) } },
    log,
    'binding'
  )
  log.push(
    entry('e99', {
      type: 'session.compacted',
      compactionId: 'first',
      direction: 'up',
      pivotTurn: 'T3',
      collapsedTurns: first.slice.collapsedTurns,
      collapsedTurnIds: first.slice.collapsedTurnIds,
      collapsedEventIds: first.collapsedEventIds,
      summary: 'First summary',
      composedText: 'First summary',
      handoff: 'First summary',
      userMessages: first.userMessages,
      filesChanged: [],
      transcriptPath: null,
      fromBindingId: 'binding',
      toBindingId: 'next',
      nativePrefix: false
    })
  )
  const second = planSummary(
    { ...input, at: { turnId: TurnId.nth(4) } },
    log,
    'binding'
  )
  const prompt = formatSliceForPrompt(second.slice)
  expect(prompt).toContain('First summary')
  expect(prompt).toContain('Third')
  expect(prompt).not.toContain('only the cache')
  expect(second.slice.collapsedTurnIds).toEqual(['T1', 'T2', 'T3'])
  expect(second.userMessages.map(item => item.text)).toEqual(['Third'])
  expect(second.collapsedEventIds).toContain('e99')
  const below = planSummary(
    { ...input, direction: 'down', at: { turnId: TurnId.nth(3) } },
    log,
    'binding'
  )
  expect(formatSliceForPrompt(below.slice)).not.toContain('First summary')
  expect(formatHandoff(below.keptParts).text).toContain('First summary')
})

test('summary handoff includes collapsed messages, but native prefixes do not repeat kept turns', () => {
  const plan = planSummary(input, history, 'binding')
  const ordinary = summaryHandoff(input, plan, 'summary', null, false)
  expect(ordinary.composedText).toContain('T1 user: First')
  expect(ordinary.composedText).toContain('T2 user: Second')
  expect(ordinary.handoff).toContain('T3 user: Pivot')
  const native = summaryHandoff(input, plan, 'summary', null, true)
  expect(native.handoff).toContain('T1 user: First')
  expect(native.handoff).not.toContain('T3 user: Pivot')
  const custom = summaryHandoff(
    { ...input, summary: 'mine' },
    plan,
    'mine',
    null,
    false
  )
  expect(custom.composedText).not.toContain('T1 user: First')
  expect(custom.handoff).toContain('T3 user: Pivot')
  const explicit = summaryHandoff(
    { ...input, summary: 'mine', includeUserMessages: true },
    plan,
    'mine',
    null,
    false
  )
  expect(explicit.composedText).toContain('T1 user: First')
})

test('a summary and its kept turns share one 60-turn selection', () => {
  const long = turns(
    Array.from({ length: 75 }, (_, index) => `message-${index + 1}`)
  )
  const request = {
    sessionId: 'session-1',
    direction: 'up',
    at: { turnId: TurnId.nth(36) }
  } as const
  const plan = planSummary(request, long, 'binding')
  const result = summaryHandoff(request, plan, 'complete summary', null, false)
  expect(result.composedText).toContain('T1 user: message-1')
  expect(result.handoff).toContain('complete summary')
  expect(result.handoff.match(/^T\d+ user:/gmu)).toHaveLength(60)
  expect(result.handoff).toContain('turns left out:')
})

test('caller summaries are kept exactly, with only the requested kept turns after them', () => {
  const plan = planSummary(input, history, 'binding')
  const summary = '  Caller text\n\nends here.\n'
  expect(
    formatHandoff([], {
      summary: {
        text: summary,
        from: TurnId.nth(1),
        to: TurnId.nth(2),
        source: 'caller'
      }
    }).text
  ).toBe(
    summary + '[End of the earlier conversation. The next message follows.]'
  )
  for (const source of [{ summary }, { summarizer: async () => summary }]) {
    const request = { ...input, ...source }
    const ordinary = summaryHandoff(request, plan, summary, null, false)
    expect(ordinary.composedText).toBe(summary)
    expect(ordinary.handoff).toBe(summary + formatHandoff(plan.keptParts).text)
    const native = summaryHandoff(request, plan, summary, null, true)
    expect(native.composedText).toBe(summary)
    expect(native.handoff).toBe(
      summary + '[End of the earlier conversation. The next message follows.]'
    )
    const withMessages = summaryHandoff(
      { ...request, includeUserMessages: true },
      plan,
      summary,
      null,
      false
    )
    expect(withMessages.composedText.startsWith(summary)).toBe(true)
    expect(withMessages.composedText).toContain('T1 user: First')
    expect(withMessages.handoff).toContain('T3 user: Pivot')
    const nativeWithMessages = summaryHandoff(
      { ...request, includeUserMessages: true },
      plan,
      summary,
      null,
      true
    )
    expect(nativeWithMessages.handoff).toContain('T1 user: First')
    expect(nativeWithMessages.handoff).not.toContain('T3 user: Pivot')
  }
})

test('summary prompts and handoffs name image paths and URLs without embedding image data', () => {
  const id = TurnId.nth(1)
  const images = [
    { path: '/work/photo.png' },
    { url: 'https://example.test/image.png' },
    { data: 'c2VjcmV0', mediaType: 'image/png' }
  ]
  const slice = {
    sessionId: 's',
    direction: 'above' as const,
    pivotTurn: id,
    collapsedTurns: { from: id, to: id },
    collapsedTurnIds: [id],
    turns: [
      {
        turnId: id,
        items: [
          {
            type: 'user_message' as const,
            turnId: id,
            text: 'look',
            images
          }
        ]
      }
    ],
    filesChanged: []
  }
  const summary = formatSliceForPrompt(slice)
  expect(summary).toContain(
    'look [image: /work/photo.png] [image: https://example.test/image.png] [1 image]'
  )
  expect(summary).not.toContain('c2VjcmV0')
})
