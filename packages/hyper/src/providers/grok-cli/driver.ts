import {
  answerParts,
  type QuestionReply
} from '../../events/question-answers.js'
import type { JsonValue } from '../../events/values.js'
import { acpPrompt } from '../acp-prompt.js'
import type { EncodedAction, ProviderAgent } from '../contract.js'
import { promptItems } from '../prompt-items.js'
import { ToolSocket } from '../tool-socket.js'
import { grokCommandsMethod } from './commands.js'
import { GrokFailure } from './failure.js'
import { fixedReply } from './fixed-answers.js'
import type { Body, State } from './state.js'
import { bytes, folderTrustOutcome, stdio } from './state.js'
import { encodeMcpRead } from './tool-ui.js'
import { workCall, workRequestId } from './work.js'

/**
 * The key of a reject's note for the model, in the permission reply's own
 * `_meta` (beside `outcome`, not inside it). With it Grok tells the model
 * the tool was not run, gives it the note, and the turn goes on; a reject
 * without it ends the turn. Undocumented: seen in Grok 1.0.116. The standard
 * suite's `approval-note` case fails if Grok stops reading it.
 */
const noteKey = 'followup_message'

/** A `{ response }` answer is Grok's result, unchanged. Null is a real result. */
const ownedResponse = (answer: JsonValue): { value: JsonValue } | null => {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer))
    return null
  if (!Object.hasOwn(answer, 'response')) return null
  const value = answer['response']
  if (value === undefined) return null
  return { value }
}

/**
 * Every question of the ask in one reply, `{ outcome: 'accepted', answers }`:
 * Grok keys answers by question text and takes each as an array, so several
 * options are several entries. Ids are positions ("1", "2", …).
 */
const questionReply = (
  vendorId: string | number,
  questions: readonly string[],
  reply: QuestionReply
): EncodedAction | null => {
  // A decline is Grok's outcome for an ask nobody answered.
  if ('declined' in reply)
    return {
      connection: stdio,
      bytes: bytes({
        jsonrpc: '2.0',
        id: vendorId,
        result: { outcome: 'cancelled' }
      })
    }
  const answers: Record<string, string[]> = {}
  for (const [id, given] of Object.entries(reply.answers)) {
    const question = questions[Number(id) - 1]
    if (question === undefined || question === '') return null
    answers[question] = answerParts(given)
  }
  return {
    connection: stdio,
    bytes: bytes({
      jsonrpc: '2.0',
      id: vendorId,
      result: { outcome: 'accepted', answers }
    })
  }
}

const restartRequired = {
  refused: {
    code: 'restart-required' as const,
    message:
      'Grok reads the model and these settings when it starts, so the agent restarts with them.'
  }
}

export const createDriver = (): ProviderAgent<State, Body>['driver'] => ({
  handoffAsItem: true,
  encode(state, command, commandId) {
    if (command.type === 'set-host-tools')
      return [
        {
          note: {
            type: 'grok-host-tools',
            tools: command.tools as unknown as JsonValue
          }
        }
      ]
    const hosted = ToolSocket.encode(state.socket, command)
    if (hosted !== undefined) return hosted
    if (command.type === 'list-commands') {
      // Grok answers for an open session; it opens during startup.
      if (state.sessionId === null) return { wait: 'agent-ready' }
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: `commands/${commandId}`,
            method: grokCommandsMethod,
            params: { sessionId: state.sessionId }
          })
        }
      ]
    }
    if (command.type === 'read-resource' || command.type === 'call-tool') {
      if (state.sessionId === null) return { wait: 'agent-ready' }
      return [encodeMcpRead(state.sessionId, command, commandId)]
    }
    if (command.type === 'fork') {
      if (command.ephemeral)
        return {
          refused: {
            code: 'fork-unsupported',
            kind: 'unsupported-by-provider',
            capability: 'fork',
            provider: 'grok-cli',
            message: 'Grok forks are persistent.'
          }
        }
      const target =
        command.point.kind === 'through-turn'
          ? state.promptIndexes[command.point.turnId]
          : undefined
      if (command.point.kind === 'through-turn' && target === undefined)
        return {
          refused: {
            code: 'fork-unsupported',
            kind: 'unsupported-by-provider',
            capability: 'fork',
            provider: 'grok-cli',
            message:
              'Grok gave no prompt number for that turn, so it cannot be forked there.'
          }
        }
      if (state.turn !== null)
        return {
          refused: {
            code: 'grok-not-ready',
            message: 'A running turn cannot be forked.'
          }
        }
      if (state.sessionId === null || state.folder.length === 0)
        return {
          refused: {
            code: 'grok-not-ready',
            message: 'Grok has not opened a session yet.'
          }
        }
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: `fork/${commandId}`,
            method: '_x.ai/session/fork',
            params: {
              sourceSessionId: state.sessionId,
              sourceCwd: state.folder,
              newCwd: state.folder,
              ...(target === undefined ? {} : { targetPromptIndex: target })
            }
          })
        }
      ]
    }
    // Model, effort, speed, and permission are launch flags.
    if (command.type === 'set-model') return restartRequired
    if (command.type === 'answer' || command.type === 'reply') {
      const pending = state.pending[command.request]
      if (pending === undefined)
        return {
          refused: GrokFailure.refusal('grok-failed', undefined, {
            kind: 'invalid-request',
            message: 'That approval is no longer open.',
            sessionId: state.hyperSessionId
          })
        }
      if (command.type === 'reply') {
        const reply =
          pending.questions === undefined
            ? null
            : questionReply(pending.vendorId, pending.questions, command.reply)
        return reply === null
          ? {
              refused: GrokFailure.refusal('grok-failed', undefined, {
                kind: 'invalid-request',
                message: 'Grok needs an answer for its questions.',
                sessionId: state.hyperSessionId
              })
            }
          : [reply]
      }
      const response = ownedResponse(command.answer)
      if (response !== null)
        return [
          {
            connection: stdio,
            bytes: bytes({
              jsonrpc: '2.0',
              id: pending.vendorId,
              result: response.value
            })
          }
        ]
      const optionId =
        typeof command.answer === 'string'
          ? command.answer
          : command.answer.choiceId
      if (pending.folderTrust === true) {
        const outcome =
          optionId === undefined || !Object.hasOwn(folderTrustOutcome, optionId)
            ? undefined
            : folderTrustOutcome[optionId]
        if (outcome === undefined)
          return {
            refused: GrokFailure.refusal('grok-failed', undefined, {
              kind: 'invalid-request',
              message: 'Grok takes trust or decline for this folder.',
              sessionId: state.hyperSessionId
            })
          }
        return [
          {
            connection: stdio,
            bytes: bytes({
              jsonrpc: '2.0',
              id: pending.vendorId,
              result: { outcome }
            })
          }
        ]
      }
      if (pending.fixed !== undefined) {
        const reply = fixedReply(pending.fixed, {
          choiceId: optionId ?? '',
          ...(typeof command.answer === 'string' ||
          command.answer.note === undefined
            ? {}
            : { note: command.answer.note }),
          ...(typeof command.answer === 'string' ||
          command.answer.content === undefined
            ? {}
            : { content: command.answer.content })
        })
        if ('refusal' in reply)
          return {
            refused: GrokFailure.refusal('grok-failed', undefined, {
              kind: 'invalid-request',
              message: reply.refusal,
              sessionId: state.hyperSessionId
            })
          }
        return [
          {
            connection: stdio,
            bytes: bytes({
              jsonrpc: '2.0',
              id: pending.vendorId,
              result: reply.result
            })
          }
        ]
      }
      if (optionId === undefined || optionId.length === 0)
        return {
          refused: GrokFailure.refusal('grok-failed', undefined, {
            kind: 'invalid-request',
            message: 'Grok needs one of the offered choices.',
            sessionId: state.hyperSessionId
          })
        }
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: pending.vendorId,
            result: {
              outcome: { outcome: 'selected', optionId },
              ...(typeof command.answer === 'string'
                ? {}
                : { _meta: { [noteKey]: command.answer.note } })
            }
          })
        }
      ]
    }
    // session/new selects Grok's default. A prompt waits while set_model
    // puts the requested model back. Grok's refusal fails that prompt.
    if (
      (command.type === 'prompt' || command.type === 'prompt-batch') &&
      state.modelError !== null
    )
      return { refused: state.modelError }
    if (
      (command.type === 'prompt' ||
        command.type === 'prompt-batch' ||
        command.type === 'set-goal' ||
        command.type === 'clear-goal') &&
      (state.sessionId === null || state.modelPending !== null)
    )
      return { wait: 'agent-ready' }
    if (state.sessionId === null)
      return {
        refused: GrokFailure.refusal('grok-failed', undefined, {
          kind: 'provider-unavailable',
          message: 'Grok has not opened a session yet.',
          sessionId: state.hyperSessionId
        })
      }
    if (
      command.type === 'set-goal' ||
      command.type === 'clear-goal' ||
      command.type === 'pause-goal' ||
      command.type === 'resume-goal'
    ) {
      // Grok takes a goal as the prompt `/goal <objective>` and clears it
      // with `/goal clear`, each a turn of its own. Its `/goal pause`,
      // `/goal resume` and `--budget` have not been run, so they are not
      // offered.
      if (
        command.type === 'pause-goal' ||
        command.type === 'resume-goal' ||
        (command.type === 'set-goal' && command.tokenBudget !== undefined)
      )
        return {
          refused: {
            code: 'goal-unsupported',
            kind: 'unsupported-by-provider',
            capability:
              command.type === 'set-goal' ? 'goalTokenBudget' : 'goalPause',
            provider: 'grok-cli',
            message:
              command.type === 'set-goal'
                ? 'Grok takes no token budget for a goal through Hyper.'
                : 'Grok cannot pause or resume a goal through Hyper.'
          }
        }
      if (state.turn !== null)
        return {
          refused: { code: 'turn-running', message: 'A turn is active.' }
        }
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: `command/${commandId}/0`,
            method: 'session/prompt',
            params: {
              sessionId: state.sessionId,
              prompt: acpPrompt(
                command.type === 'set-goal'
                  ? `/goal ${command.objective}`
                  : '/goal clear'
              )
            }
          })
        }
      ]
    }
    if (command.type === 'prompt' || command.type === 'prompt-batch') {
      // Grok runs a prompt under the string in `_meta.promptId` (undocumented,
      // seen in 1.0.116): its queue entry, every frame of its turn and its
      // reply name it. The fold opens a prompt queued behind a running turn
      // by it. Grok does not check it is unique, so it must never repeat.
      // It cannot: the host encodes a command once and saves these bytes
      // with it; a reattach writes the saved bytes, Keeper writes each op id
      // once, and a command written (or of unknown delivery) is never
      // written again. The id is the one in `command/<id>/0`, so it could
      // repeat only where that JSON-RPC id would. A steer has a command id
      // of its own, and its interject carries no prompt id, so a missed
      // steer sent later as a prompt reuses nothing.
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: `command/${commandId}/0`,
            method: 'session/prompt',
            params: {
              sessionId: state.sessionId,
              prompt: promptItems(command, message =>
                acpPrompt(message.text, message.images)
              ),
              _meta: { promptId: commandId }
            }
          })
        }
      ]
    }
    if (command.type === 'work') {
      // Held work: Grok's own list, kill, cancel and delete calls.
      if (state.sessionId === null) return { wait: 'agent-ready' }
      const call = workCall(state.work, state.sessionId, command.request)
      if ('refused' in call)
        return {
          refused: {
            code: 'grok-work-unsupported',
            kind: 'unsupported-by-provider',
            capability: 'work',
            provider: 'grok-cli',
            message: call.refused
          }
        }
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: workRequestId(commandId, command.request),
            method: call.method,
            params: call.params
          })
        }
      ]
    }
    if (command.type === 'compact') {
      // `_x.ai/compact_conversation` (undocumented, seen in Grok 1.0.116)
      // compacts with no prompt and no turn of Grok's. Idle, the fold makes
      // it a turn of its own; during a turn Grok compacts at once, inside it.
      // One request at a time: while one is unanswered another is refused,
      // as Codex refuses during a running compaction.
      if (state.compactAsked !== null)
        return {
          refused: {
            code: 'turn-running',
            message: 'A Grok compaction is already running.'
          }
        }
      return [
        { note: { type: 'compact-requested' } },
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: `command/${commandId}/0`,
            method: '_x.ai/compact_conversation',
            params: {
              sessionId: state.sessionId,
              ...(command.instructions === undefined
                ? {}
                : { customInstructions: command.instructions })
            }
          })
        }
      ]
    }
    if (command.type === 'steer') {
      // A second prompt would queue another turn. Interject puts the
      // text into the turn that is already running.
      if (state.turn === null)
        return {
          refused: {
            code: 'turn-idle',
            message: 'There is no open turn to steer.'
          }
        }
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            id: `command/${commandId}/0`,
            method: '_x.ai/interject',
            // Grok echoes interjectionId on its notice (undocumented,
            // seen in 1.0.116), so the echo names this steer.
            params: {
              sessionId: state.sessionId,
              text: command.text,
              interjectionId: commandId
            }
          })
        }
      ]
    }
    if (command.type === 'interrupt')
      return [
        {
          connection: stdio,
          bytes: bytes({
            jsonrpc: '2.0',
            method: 'session/cancel',
            params: {
              sessionId: state.sessionId,
              _meta: { cancelTrigger: 'ctrl_c' }
            }
          })
        }
      ]
    return {
      refused: {
        code: 'unsupported',
        message: `Grok does not handle ${command.type} yet.`
      }
    }
  }
})
