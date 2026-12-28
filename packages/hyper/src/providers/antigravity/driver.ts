import type { QuestionReply } from '../../events/question-answers.js'
import type { JsonValue } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import { acpPrompt } from '../acp-prompt.js'
import type { Command, ProviderAgent } from '../contract.js'
import { promptItems } from '../prompt-items.js'
import { ToolSocket } from '../tool-socket.js'
import type { StartPlan } from './settings.js'
import type { Body, FormQuestion, State } from './state.js'
import { bytes, planFrom, stdio } from './state.js'

/** The JSON-RPC id of a prompt is `command/<commandId>/0`, as the driver writes it. */
const promptIdOf = (commandId: string): string => `command/${commandId}/0`

const promptBytes = (
  id: string,
  sessionId: string | null,
  prompt: ReturnType<typeof acpPrompt>
) =>
  bytes({
    jsonrpc: '2.0',
    id,
    method: 'session/prompt',
    params: {
      sessionId,
      prompt
    }
  })

const refuse = (code: string, message: string) => ({
  refused: { code, message }
})

/**
 * The form agy asked, filled from the consumer's answers: the option values
 * for each question, and typed text in its text field. A decline is the
 * form's own decline. A string is why the answers do not fit the form.
 */
const formResult = (
  questions: readonly FormQuestion[],
  reply: QuestionReply
): JsonValue | string => {
  if ('declined' in reply) return { action: 'decline' }
  const content: Record<string, JsonValue> = {}
  for (const [id, answer] of Object.entries(reply.answers)) {
    const question = questions.find(item => item.id === id)
    if (question === undefined) return `This ask has no question "${id}".`
    // Options are matched by position: the n-th pick of a label is the n-th
    // option with that label, so options that share a label stay apart.
    const values: string[] = []
    const used = new Set<number>()
    for (const label of answer.options ?? []) {
      const index = question.options.findIndex(
        (item, at) => item.label === label && !used.has(at)
      )
      const option = question.options[index]
      if (option === undefined)
        return `Question "${id}" has no option "${label}".`
      used.add(index)
      values.push(option.value)
    }
    if (question.takes === 'many' && values.length > 0) content[id] = values
    if (question.takes === 'one' && values[0] !== undefined)
      content[id] = values[0]
    if (answer.text !== undefined) {
      const field = question.takes === 'text' ? id : question.other
      if (field === null) return `Question "${id}" takes no typed answer.`
      content[field] = answer.text
    }
  }
  return { action: 'accept', content }
}
export const createDriver = (): ProviderAgent<State, Body>['driver'] => ({
  handoffAsItem: true,
  encode(state, command: Command, commandId) {
    if (!state.ready) return { wait: 'agent-ready' }
    if (command.type === 'set-host-tools')
      return [
        {
          note: {
            type: 'antigravity-host-tools',
            tools: {
              ...command.tools,
              tools: command.tools.tools.map(tool => ({ ...tool }))
            }
          }
        }
      ]
    const toolReply = ToolSocket.encode(state.socket, command)
    if (toolReply !== undefined) return [...toolReply]
    if (command.type === 'set-model') {
      if (state.change !== null)
        return refuse(
          'antigravity-settings-busy',
          'A settings change is still waiting for agy.'
        )
      const merged = { ...state.settings, ...command.settings }
      let plan: StartPlan
      try {
        plan = planFrom(merged)
      } catch (error) {
        if (error instanceof HyperFailure)
          return {
            refused: {
              code: 'antigravity-settings',
              kind: 'invalid-request' as const,
              message: error.message
            }
          }
        return refuse(
          'antigravity-settings',
          error instanceof Error ? error.message : 'Invalid settings.'
        )
      }
      // A level that needs a different launch flag starts a new agent.
      if (
        state.plan !== null &&
        plan.skipPermissions !== state.plan.skipPermissions
      )
        return refuse(
          'restart-required',
          'Antigravity applies this permission level when it starts, so the agent restarts with it.'
        )
      return [
        {
          note: {
            type: 'antigravity-settings',
            settings: merged as JsonValue
          }
        }
      ]
    }
    const form =
      command.type === 'reply' ? state.forms[command.request] : undefined
    if (command.type === 'reply' && form !== undefined) {
      const result = formResult(form.questions, command.reply)
      if (typeof result === 'string')
        return refuse('antigravity-form-answer', result)
      return [
        {
          connection: stdio,
          bytes: bytes({ jsonrpc: '2.0', id: form.vendorId, result })
        }
      ]
    }
    if (
      command.type === 'reply' &&
      state.question !== null &&
      command.request === state.question.key
    ) {
      if (state.continuing !== null)
        return refuse(
          'antigravity-answer-sent',
          'That question was already answered.'
        )
      // One prompt answers every question: the answers' text.
      const reply = command.reply
      // Nothing goes to agy: the ask closes here and its turn ends.
      if ('declined' in reply)
        return [
          {
            note: {
              type: 'antigravity-question-decline',
              request: command.request
            }
          }
        ]
      return [
        {
          note: {
            type: 'antigravity-question-answer',
            request: command.request,
            text: reply.text,
            answers: reply.answers
          }
        },
        {
          connection: stdio,
          bytes: promptBytes(
            promptIdOf(commandId),
            state.vendorSessionId,
            acpPrompt(reply.text)
          )
        }
      ]
    }
    if (command.type === 'interrupt' && state.question !== null) {
      // Nothing is open in agy while a question waits; the fold ends the turn.
      return [{ note: { type: 'antigravity-interrupt-question' } }]
    }
    if (command.type === 'interrupt') {
      if (state.turn === null)
        return refuse('turn-ended', 'Antigravity turn is not running.')
      // ACP's cancel is a notification: agy ends its prompts with `cancelled`.
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            method: 'session/cancel',
            params: { sessionId: state.vendorSessionId }
          })
        }
      ]
    }
    if (command.type === 'answer') {
      const request = state.pending[command.request]
      if (request === undefined)
        return refuse('antigravity-request-closed', 'Request is not open.')
      // A consumer's own JSON is sent exactly as given.
      const answer = command.answer
      if (
        answer !== null &&
        typeof answer === 'object' &&
        !Array.isArray(answer) &&
        Object.hasOwn(answer, 'response')
      )
        return [
          {
            connection: stdio,
            bytes: bytes({
              jsonrpc: '2.0',
              id: request.vendorId,
              result: answer['response']
            })
          }
        ]
      const offer =
        typeof answer === 'string'
          ? request.offered.find(candidate => candidate.choice.id === answer)
          : undefined
      if (offer === undefined)
        return refuse('antigravity-unknown-choice', 'Unknown approval choice.')
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: request.vendorId,
            result: {
              outcome: { outcome: 'selected', optionId: offer.optionId }
            }
          })
        }
      ]
    }
    if (command.type === 'work') {
      // agy's only control for its held work is session/cancel, which ends all
      // of it; its work is listed from the record, as agy has no list.
      if (command.request.op !== 'cancel-all')
        return refuse(
          'antigravity-work-unsupported',
          command.request.op === 'cancel'
            ? 'Antigravity has no cancel for one item; only cancelling everything.'
            : `Antigravity has no ${command.request.op} for its held work.`
        )
      return [
        { note: { type: 'antigravity-cancel-all' } },
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            method: 'session/cancel',
            params: { sessionId: state.vendorSessionId }
          })
        }
      ]
    }
    if (command.type === 'steer') {
      // A steer is refused only while the turn is not open or a question is open.
      // agy takes a steer while another is in flight, so that one is sent too.
      if (state.turn === null || state.question !== null)
        return [
          {
            note: { type: 'antigravity-steer', commandId, outcome: 'missed' }
          }
        ]
      return [
        {
          connection: stdio,
          bytes: promptBytes(
            promptIdOf(commandId),
            state.vendorSessionId,
            acpPrompt(command.text, command.images)
          )
        }
      ]
    }
    if (command.type === 'prompt' || command.type === 'prompt-batch') {
      if (state.turn !== null)
        return refuse('turn-running', 'An Antigravity turn is already running.')
      return [
        {
          connection: stdio,
          bytes: promptBytes(
            promptIdOf(commandId),
            state.vendorSessionId,
            promptItems(command, message =>
              acpPrompt(message.text, message.images)
            )
          )
        }
      ]
    }
    return refuse(
      'antigravity-not-implemented',
      `Antigravity does not support ${command.type} yet.`
    )
  }
})
