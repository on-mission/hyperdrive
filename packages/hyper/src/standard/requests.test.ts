import { expect, test, vi } from 'vitest'
import type { SessionView } from '../events/session-types.js'
import type { SharedEntry } from '../index.js'
import { type RequestPolicy, requestListener } from './requests.js'

const envelope = {
  sessionId: 'session',
  turnId: 'turn',
  formatVersion: 1 as const,
  at: 0
}
const approval = {
  ...envelope,
  id: 'ask-approval',
  type: 'approval.requested',
  approvalId: 'approval',
  subject: { kind: 'command', command: 'ls -la' },
  choices: [
    { id: 'approve', effect: 'approve', scope: 'once', origin: 'protocol' },
    { id: 'reject', effect: 'decline', scope: 'once', origin: 'protocol' }
  ]
} as const
const question = {
  ...envelope,
  id: 'ask-question',
  type: 'question',
  questionId: 'question',
  request: {},
  questions: [
    {
      id: 'color',
      text: 'Pick a color',
      options: [],
      multiSelect: false,
      allowsText: true
    }
  ]
} as const
const ended = (outcome: 'completed' | 'stopped'): SharedEntry => ({
  ...envelope,
  id: 'end',
  type: 'turn.completed',
  outcome
})

const fixture = (policy: RequestPolicy = {}) => {
  const manager = {
    answerApproval: vi.fn(
      async (): Promise<{ outcome: 'declined' | 'approved' }> => ({
        outcome: 'declined'
      })
    ),
    declineQuestion: vi.fn(async () => ({ outcome: 'declined' as const })),
    getSession: vi.fn(
      async () =>
        ({
          pendingQuestionId: null,
          openApprovalIds: []
        }) as unknown as SessionView & { lastEntryId: null; lastTurn: null }
    )
  }
  const declined = vi.fn()
  const failed = vi.fn()
  const listen = requestListener(manager, 'session', policy, {
    declined,
    failed
  })
  return { manager, declined, failed, listen }
}

test('declines unexpected blocking approval and question once and allows completion', async () => {
  const { manager, declined, failed, listen } = fixture()
  listen({ ...approval, choices: [...approval.choices] })
  listen({ ...approval, choices: [...approval.choices] })
  listen({
    ...question,
    questions: [{ ...question.questions[0], options: [] }]
  })
  listen(ended('completed'))
  await vi.waitFor(() => expect(declined).toHaveBeenCalledTimes(2))
  expect(manager.answerApproval).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      approvalId: 'approval',
      choiceId: 'reject'
    })
  )
  expect(manager.declineQuestion).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      questionId: 'question'
    })
  )
  expect(declined).toHaveBeenCalledWith(
    'declined an unexpected approval: ls -la'
  )
  expect(declined).toHaveBeenCalledWith(
    'declined an unexpected question: Pick a color'
  )
  expect(failed).not.toHaveBeenCalled()
})

test('reports the declined request immediately if its turn cannot finish', async () => {
  const { failed, listen } = fixture()
  listen({ ...approval, choices: [...approval.choices] })
  listen(ended('stopped'))
  await vi.waitFor(() =>
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'declined an unexpected approval: ls -la. The turn ended as stopped.'
      })
    )
  )
})

test('fails promptly when a blocking approval has no advertised decline', async () => {
  const { manager, failed, listen } = fixture()
  manager.getSession.mockResolvedValueOnce({
    ...(await manager.getSession()),
    openApprovalIds: ['approval']
  })
  listen({ ...approval, choices: [] })
  await vi.waitFor(() =>
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Could not decline unexpected approval: ls -la'
      })
    )
  )
  expect(manager.answerApproval).not.toHaveBeenCalled()
})

test('leaves expected and nonblocking requests to their case or harness', () => {
  const { manager, listen } = fixture({
    manualApprovals: true,
    manualQuestions: true
  })
  listen({ ...approval, choices: [...approval.choices] })
  listen({
    ...question,
    questions: [{ ...question.questions[0], options: [] }]
  })
  const other = fixture()
  other.listen({ ...approval, blocking: false, choices: [...approval.choices] })
  other.listen({
    ...question,
    questionId: 'async:question',
    questions: [{ ...question.questions[0], options: [] }]
  })
  expect(manager.answerApproval).not.toHaveBeenCalled()
  expect(manager.declineQuestion).not.toHaveBeenCalled()
  expect(other.manager.answerApproval).not.toHaveBeenCalled()
  expect(other.manager.declineQuestion).not.toHaveBeenCalled()
})

test('approves expected fixture tools and ignores a closed request on replay', async () => {
  const { manager, declined, failed, listen } = fixture({
    approve: /read_fixture/
  })
  manager.answerApproval.mockResolvedValueOnce({ outcome: 'approved' })
  manager.answerApproval.mockRejectedValueOnce(
    new Error('That approval is no longer open.')
  )
  listen({
    ...approval,
    subject: { kind: 'mcp-tool', tool: 'read_fixture' },
    choices: [...approval.choices]
  })
  listen({ ...approval, approvalId: 'closed', choices: [...approval.choices] })
  await vi.waitFor(() => expect(manager.getSession).toHaveBeenCalledOnce())
  expect(manager.answerApproval).toHaveBeenCalledWith(
    expect.objectContaining({ choiceId: 'approve' })
  )
  expect(declined).not.toHaveBeenCalled()
  expect(failed).not.toHaveBeenCalled()
})
