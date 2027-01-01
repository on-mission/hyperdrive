import { answerParts } from '../../events/question-answers.js'
import type { ImageRef } from '../../events/schema.js'
import type { Failure, JsonValue } from '../../events/values.js'
import type { Command, ProviderAgent } from '../contract.js'
import { harnessOptionsFor } from '../harness-options.js'
import { imageData, imageMediaType } from '../image.js'
import { promptItems } from '../prompt-items.js'
import { ToolSocket } from '../tool-socket.js'
import { codexProviderId } from './provider-id.js'
import type { Body, State } from './state.js'
import { bytes, rejectedTurnPrefix, resolvedSettings, stdio } from './state.js'
import { codexConfig } from './thread-configuration.js'
import { resourceReadMethod, toolCallMethod } from './tool-ui.js'

const promptInput = (text: string, images?: readonly ImageRef[]) => [
  ...(text.length > 0 || !images?.length
    ? [{ type: 'text', text, text_elements: [] }]
    : []),
  ...(images ?? []).map(image =>
    image.path !== undefined
      ? { type: 'localImage', path: image.path }
      : {
          type: 'image',
          url: `data:${imageMediaType(image)};base64,${imageData(image)}`
        }
  )
]

/**
 * Codex continues with a turn start that has no input: the model runs again
 * on the saved conversation. Codex takes that after any turn, so after a
 * completed one it would answer the same prompt a second time, and a prompt
 * Codex rejected never became a turn of its conversation.
 */
const nothingToContinue = (
  state: State,
  turn: Extract<Command, { type: 'continue' }>['turn']
): Failure | undefined => {
  const refuse = (message: string): Failure => ({
    code: 'nothing-to-continue',
    kind: 'invalid-request',
    provider: codexProviderId,
    message
  })
  if (state.turn !== null) return refuse('A Codex turn is running.')
  if (turn.outcome === 'completed')
    return refuse('The last turn completed. There is nothing to continue.')
  if (turn.turnId.startsWith(rejectedTurnPrefix))
    return refuse(
      'Codex rejected the last prompt before a turn began. There is nothing to continue.'
    )
  return undefined
}

/**
 * A system message is a developer message through `additionalContext` with
 * kind `application`, keyed by the message's own id: Codex skips a key whose
 * value it already delivered, so each message needs a key of its own.
 */
const systemContext = (
  messages: readonly { id: string; text: string }[]
): Record<string, { value: string; kind: 'application' }> | undefined =>
  messages.length === 0
    ? undefined
    : Object.fromEntries(
        messages.map(({ id, text }) => [
          id,
          { value: text, kind: 'application' }
        ])
      )

const unsupportedSystem = (code: string, message: string) => ({
  refused: {
    code,
    kind: 'unsupported-by-provider' as const,
    capability: 'messageRoles' as const,
    message
  }
})

export const createDriver = (): ProviderAgent<State, Body>['driver'] => ({
  handoffAsItem: true,
  encode(state, command, commandId) {
    if (command.type === 'set-host-tools')
      return [{ note: { type: 'codex-host-tools', tools: command.tools } }]
    const socketReply = ToolSocket.encode(state.socket, command)
    if (socketReply !== undefined) return [...socketReply]
    const fail = (message: string) => ({
      refused: { code: 'codex-not-ready', message }
    })
    if (command.type === 'set-model') {
      const model = command.settings['model']
      if (
        model !== undefined &&
        (typeof model !== 'string' || model.trim().length === 0)
      )
        return fail('Invalid Codex model.')
      try {
        const settings = resolvedSettings(
          {
            ...state.settings,
            ...command.settings
          },
          Object.hasOwn(Object(state.settings['settings']), 'permission')
        )
        return [
          {
            note: { type: 'codex-settings', settings: settings as JsonValue }
          }
        ]
      } catch {
        return fail('Invalid Codex settings.')
      }
    }
    let frame: unknown
    if (
      command.type === 'answer' ||
      command.type === 'reply' ||
      command.type === 'tool-result'
    ) {
      const request = state.pending[command.request]
      if (request === undefined) return fail('Request is not open.')
      let result: unknown
      if (command.type === 'reply') {
        if (request.method === 'async-agent-question') {
          // Answered by the next prompt: the answers' text.
          const reply = command.reply
          if (request.asyncQuestion === undefined)
            return fail('A question answer is required.')
          // Nothing goes to Codex: the ask closes here.
          if ('declined' in reply)
            return [
              {
                note: { type: 'codex-async-decline', request: command.request }
              }
            ]
          const prompt = this.encode(
            state,
            {
              type: state.turn === null ? 'prompt' : 'steer',
              text: reply.text
            },
            commandId
          )
          if (!Array.isArray(prompt)) return prompt
          return [
            {
              note: {
                type: 'codex-async-answer',
                request: command.request,
                text: reply.text,
                answers: reply.answers
              }
            },
            ...prompt
          ]
        }
        if (request.method === 'item/tool/requestUserInput') {
          // Every question at once, under Codex's ids.
          const reply = command.reply
          // A decline is the response with no answers.
          const given = 'declined' in reply ? {} : reply.answers
          return [
            {
              connection: stdio,
              bytes: bytes({
                id: request.id,
                result: {
                  answers: Object.fromEntries(
                    Object.entries(given).map(([id, given]) => [
                      id,
                      { answers: answerParts(given) }
                    ])
                  )
                }
              })
            }
          ]
        }
        return fail('That request is not a question.')
      }
      if (command.type === 'answer') {
        const answer = command.answer
        if (
          answer !== null &&
          typeof answer === 'object' &&
          !Array.isArray(answer) &&
          Object.hasOwn(answer, 'response')
        ) {
          result = answer['response']
        } else if (
          typeof answer === 'object' &&
          answer !== null &&
          answer.content !== undefined &&
          request.method === 'mcpServer/elicitation/request' &&
          answer.choiceId === 'accept' &&
          request.choices?.[answer.choiceId] !== undefined
        ) {
          result = { action: 'accept', content: answer.content }
        } else {
          const choice = typeof answer === 'string' ? answer : null
          if (choice === null || request.choices?.[choice] === undefined)
            return fail('Unknown approval choice.')
          result = request.choices[choice]
        }
      } else {
        const answer = command.result
        if (
          answer === null ||
          Array.isArray(answer) ||
          typeof answer !== 'object' ||
          typeof answer['text'] !== 'string' ||
          typeof answer['failed'] !== 'boolean'
        )
          return fail('Invalid host tool result.')
        result = answer['failed']
          ? { errorMessage: answer['text'], success: false }
          : {
              contentItems: [{ type: 'inputText', text: answer['text'] }],
              success: true
            }
      }
      frame = { id: request.id, result }
    } else {
      if (state.thread === null)
        return command.type === 'prompt' ||
          command.type === 'prompt-batch' ||
          command.type === 'compact' ||
          command.type === 'continue' ||
          command.type === 'set-goal' ||
          command.type === 'pause-goal' ||
          command.type === 'resume-goal' ||
          command.type === 'clear-goal' ||
          command.type === 'read-resource' ||
          command.type === 'call-tool'
          ? { wait: 'agent-ready' }
          : fail('Codex thread is not ready.')
      const id = `command/${commandId}/0`
      if (command.type === 'work') {
        // Held work: Codex's background terminals and its thread queue.
        const threadId = state.thread
        const request = command.request
        const call = (part: string, method: string, params: object) => ({
          connection: stdio,
          bytes: bytes({
            id: `${commandId}/${part}`,
            method,
            params: { threadId, ...params }
          })
        })
        if (request.op === 'list')
          return [
            call('terminals', 'thread/backgroundTerminals/list', {}),
            call('queue', 'thread/queue/list', {})
          ]
        if (request.op === 'read-output')
          return {
            refused: {
              code: 'codex-work-unsupported',
              message:
                "Codex gives a background terminal's output only as it streams."
            }
          }
        if (request.op === 'cancel-all')
          return {
            refused: {
              code: 'codex-work-unsupported',
              message:
                'Codex has no control that cancels all held work at once.'
            }
          }
        if (request.op === 'reorder')
          return [
            call('reorder', 'thread/queue/reorder', {
              queuedSubmissionIds: request.workIds
            })
          ]
        // A cancel asks Codex to end the id both ways: a background terminal's
        // process and a queued message never share an id, and Codex answers
        // for each (terminated / deleted false for an id it doesn't hold).
        // Hyper's own picture of what Codex holds may lag, so it isn't used.
        if (request.op === 'cancel')
          return [
            call('cancel-terminal', 'thread/backgroundTerminals/terminate', {
              processId: request.workId
            }),
            call('cancel-queued', 'thread/queue/delete', {
              queuedSubmissionId: request.workId
            })
          ]
        if (request.op === 'edit')
          return [
            call('edit', 'thread/queue/update', {
              queuedSubmissionId: request.workId,
              input: [{ type: 'text', text: request.text, text_elements: [] }]
            })
          ]
        return [
          call('start', 'thread/queue/start', {
            queuedSubmissionId: request.workId
          })
        ]
      }
      if (command.type === 'set-goal')
        frame = {
          id,
          method: 'thread/goal/set',
          params: {
            threadId: state.thread,
            objective: command.objective,
            ...(command.tokenBudget === undefined
              ? {}
              : { tokenBudget: command.tokenBudget }),
            origin: 'user'
          }
        }
      else if (command.type === 'pause-goal' || command.type === 'resume-goal')
        frame = {
          id,
          method: 'thread/goal/set',
          params: {
            threadId: state.thread,
            status: command.type === 'pause-goal' ? 'paused' : 'active',
            origin: 'user'
          }
        }
      else if (command.type === 'clear-goal')
        frame = {
          id,
          method: 'thread/goal/clear',
          params: { threadId: state.thread, origin: 'user' }
        }
      else if (command.type === 'compact') {
        // Codex ends a running turn as interrupted when it takes this call,
        // so it is never sent during one.
        if (state.turn !== null)
          return {
            refused: {
              code: 'turn-running',
              message: 'Codex would interrupt the running turn to compact.'
            }
          }
        // One compaction at a time: a second would take over the first's
        // place, and the first would never be answered.
        if (state.compact !== null)
          return {
            refused: {
              code: 'turn-running',
              message: 'A Codex compaction is under way.'
            }
          }
        // A prompt or a continue is written and its turn has not started.
        // The next turn Codex starts is theirs, and must not be taken for
        // the compaction's.
        if (state.continuing !== null || state.pendingPromptReplies.size > 0)
          return {
            refused: {
              code: 'turn-running',
              message: 'A Codex turn is about to start.'
            }
          }
        frame = {
          id,
          method: 'thread/compact/start',
          params: { threadId: state.thread }
        }
      } else if (command.type === 'read-resource') {
        frame = {
          id,
          method: resourceReadMethod,
          params: {
            threadId: state.thread,
            server: command.server,
            uri: command.uri
          }
        }
      } else if (command.type === 'call-tool') {
        frame = {
          id,
          method: toolCallMethod,
          params: {
            threadId: state.thread,
            server: command.server,
            tool: command.tool,
            ...(command.arguments === undefined
              ? {}
              : { arguments: command.arguments })
          }
        }
      } else if (command.type === 'fork') {
        if (state.turn !== null || state.helpers.length !== 0)
          return fail('Cannot fork a running Codex turn.')
        if (
          command.point.kind === 'through-turn' &&
          command.point.turnId.length === 0
        )
          return fail('A Codex turn id is required.')
        frame = {
          id,
          method: 'thread/fork',
          params: {
            threadId: state.thread,
            ...(command.point.kind === 'through-turn'
              ? { lastTurnId: command.point.turnId }
              : {}),
            ephemeral: command.ephemeral,
            excludeTurns: true,
            cwd: state.settings['folder'],
            model: state.settings['model'],
            approvalPolicy: state.settings['approvalPolicy'],
            sandbox: state.settings['sandbox'],
            config: codexConfig(state),
            ...(state.settings['serviceTier'] !== undefined
              ? { serviceTier: state.settings['serviceTier'] }
              : {}),
            ...(typeof state.settings['appendSystemPrompt'] === 'string' &&
            state.settings['appendSystemPrompt'].length > 0
              ? {
                  developerInstructions: state.settings['appendSystemPrompt']
                }
              : {})
          }
        }
      } else if (
        command.type === 'prompt' ||
        command.type === 'prompt-batch' ||
        command.type === 'continue'
      ) {
        const messages =
          command.type === 'continue'
            ? []
            : command.type === 'prompt-batch'
              ? command.messages
              : [{ ...command, messageId: commandId }]
        const system = messages.filter(message => message.role === 'system')
        // Refused before any wait: a system message with images never goes.
        if (system.some(message => message.images?.length))
          return unsupportedSystem(
            'codex-system-images',
            'Codex takes a system message as text only, without images.'
          )
        // A compaction is asked for and its turn has not ended. Until it
        // starts, the next turn Codex starts is the compaction's; while it
        // runs, Codex takes no input. A prompt waits for its end, and a
        // continue is refused.
        if (state.compact !== null) {
          if (command.type !== 'continue') return { wait: 'agent-ready' }
          return {
            refused: {
              code: 'turn-running',
              kind: 'invalid-request',
              provider: codexProviderId,
              message: 'A Codex compaction is under way.'
            }
          }
        }
        if (command.type === 'continue') {
          const nothing = nothingToContinue(state, command.turn)
          if (nothing !== undefined) return { refused: nothing }
        }
        const users = messages.filter(message => message.role !== 'system')
        // The pending handoff (`context`) is sent first in every case,
        // a lone system message included.
        const input =
          command.type === 'continue'
            ? []
            : command.type === 'prompt-batch'
              ? [
                  ...(command.context === undefined
                    ? []
                    : promptInput(command.context)),
                  ...users.flatMap(message =>
                    promptInput(message.text, message.images)
                  )
                ]
              : command.role === 'system'
                ? command.context === undefined
                  ? []
                  : promptInput(command.context)
                : promptItems(command, message =>
                    promptInput(message.text, message.images)
                  )
        const additionalContext = systemContext(
          system.map(message => ({ id: message.messageId, text: message.text }))
        )
        const sandbox = state.settings['sandbox']
        if (
          sandbox !== 'read-only' &&
          sandbox !== 'danger-full-access' &&
          sandbox !== 'workspace-write' &&
          sandbox !== undefined
        )
          return fail('Codex sandbox setting is required.')
        const type =
          sandbox === 'read-only'
            ? 'readOnly'
            : sandbox === 'danger-full-access'
              ? 'dangerFullAccess'
              : 'workspaceWrite'
        frame = {
          id,
          method: 'turn/start',
          params: {
            threadId: state.thread,
            input,
            ...(additionalContext === undefined ? {} : { additionalContext }),
            model: state.settings['model'],
            ...(state.settings['interaction'] !== undefined
              ? {
                  collaborationMode: {
                    mode: state.settings['interaction'],
                    settings: {
                      model: state.settings['model'],
                      developer_instructions: null,
                      ...(state.settings['effort'] !== undefined
                        ? { reasoning_effort: state.settings['effort'] }
                        : {})
                    }
                  }
                }
              : {}),
            ...(state.settings['approvalPolicy'] !== undefined
              ? { approvalPolicy: state.settings['approvalPolicy'] }
              : {}),
            ...(state.settings['effort'] !== undefined
              ? { effort: state.settings['effort'] }
              : {}),
            ...(state.settings['serviceTier'] !== undefined
              ? { serviceTier: state.settings['serviceTier'] }
              : {}),
            // The consumer's choice, else the person's own setting as Codex
            // reported it at start, else "auto": Codex's models ask for none
            // unless told.
            summary:
              harnessOptionsFor(state.settings, 'codex')[
                'model_reasoning_summary'
              ] ??
              state.personSummary ??
              'auto',
            ...(sandbox === undefined ? {} : { sandboxPolicy: { type } })
          }
        }
      } else if (command.type === 'steer') {
        if (state.turn === null) return fail('Codex turn is not ready.')
        // Codex refuses a steer with no user input ("input must not be empty").
        if (command.role === 'system')
          return unsupportedSystem(
            'codex-system-steer',
            'Codex cannot add a system message to a running turn; queue it for the next turn.'
          )
        frame = {
          id,
          method: 'turn/steer',
          params: {
            threadId: state.thread,
            expectedTurnId: state.turn,
            clientUserMessageId: commandId,
            input: promptInput(command.text, command.images)
          }
        }
      } else if (command.type === 'interrupt') {
        if (state.turn === null)
          return {
            refused: { code: 'turn-ended', message: 'No Codex turn is active.' }
          }
        frame = {
          id,
          method: 'turn/interrupt',
          params: { threadId: state.thread, turnId: state.turn }
        }
      } else return fail('Settings changes are not supported yet.')
    }
    if (command.type === 'continue')
      return [
        { note: { type: 'codex-continue', turnId: command.turn.turnId } },
        { connection: stdio, bytes: bytes(frame) }
      ]
    // The note marks the compaction as asked for before its request goes
    // out, so a prompt sent right behind it already waits.
    if (command.type === 'compact')
      return [
        { note: { type: 'codex-compact' } },
        { connection: stdio, bytes: bytes(frame) }
      ]
    return [{ connection: stdio, bytes: bytes(frame) }]
  }
})
