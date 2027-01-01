import { answerParts } from '../../events/question-answers.js'
import { Catalogue } from '../catalogue.js'
import type { ProviderAgent } from '../contract.js'
import { hostToolContent, hostToolImages } from '../mcp-result.js'
import { promptItems } from '../prompt-items.js'
import { answerClaudeApproval } from './approval.js'
import { ClaudeCatalogue } from './catalogue.js'
import { answerElicitation } from './elicitation.js'
import type { Body, State } from './state.js'
import {
  bytes,
  clashingServer,
  hostNameConflict,
  object,
  stdio
} from './state.js'
import { mcpReadControl } from './tool-ui.js'
import { userBlocks, userContent } from './user-content.js'

export const createDriver = (): ProviderAgent<State, Body>['driver'] => ({
  handoffAsItem: true,
  encode(state, command, commandId) {
    const fail = (message: string) => ({
      refused: { code: 'claude-not-ready', message }
    })
    let frame: unknown
    if (command.type === 'list-commands') {
      if (!state.ready) return { wait: 'agent-ready' }
      // A worker started before it took this call would not answer it.
      if (!state.listsCommands)
        return {
          refused: {
            code: 'restart-required',
            message:
              'This Claude agent was started before Hyper could ask it for its commands. Restart the agent to list them.'
          }
        }
      frame = {
        kind: 'control',
        id: `commands/${commandId}`,
        method: 'supportedCommands'
      }
    } else if (
      command.type === 'read-resource' ||
      command.type === 'call-tool'
    ) {
      if (!state.ready) return { wait: 'agent-ready' }
      // A worker started before it took these calls would not answer them.
      if (!state.readsMcp)
        return {
          refused: {
            code: 'restart-required',
            message:
              'This Claude agent was started before Hyper could ask it for MCP resources and tool calls. Restart the agent to use them.'
          }
        }
      frame = mcpReadControl(command, commandId)
    } else if (command.type === 'work') {
      // Claude's own controls for its background tasks: stop_task and
      // get_task_output. It has none for crons or wakeups, and no list call.
      const request = command.request
      const unsupported = (message: string) => ({
        refused: {
          code: 'claude-work-unsupported',
          kind: 'unsupported-by-provider' as const,
          provider: 'claude',
          message
        }
      })
      if (request.op !== 'cancel' && request.op !== 'read-output')
        return unsupported(
          request.op === 'list'
            ? 'Claude has no call that lists its held work; Hyper lists it from what Claude reported.'
            : `Claude has no control for ${request.op === 'cancel-all' ? 'cancelling all held work' : 'queued messages'}.`
        )
      if (
        request.op === 'cancel' &&
        state.work.schedules[request.workId] !== undefined
      )
        return unsupported(
          'Claude has no control that cancels a cron or wakeup; only its own CronDelete or ScheduleWakeup stop does.'
        )
      if (!state.ready) return { wait: 'agent-ready' }
      // A worker started before it took these calls would not answer them.
      if (!state.controlsTasks)
        return {
          refused: {
            code: 'restart-required',
            message:
              'This Claude agent was started before Hyper could stop or read its tasks. Restart the agent to use them.'
          }
        }
      frame = {
        kind: 'control',
        id: `work/${commandId}/${request.op}`,
        method: request.op === 'cancel' ? 'stopTask' : 'getTaskOutput',
        value: request.workId
      }
    } else if (command.type === 'fork') {
      if (state.turn !== null) return fail('A running turn cannot be forked.')
      if (command.ephemeral)
        return {
          refused: {
            code: 'fork-unsupported',
            kind: 'unsupported-by-provider',
            capability: 'fork',
            provider: 'claude',
            message: 'Claude forks are persistent.'
          }
        }
      if (
        state.session === null ||
        typeof state.settings['folder'] !== 'string'
      )
        return fail('Claude session is not ready to fork.')
      const upToMessageId =
        command.point.kind === 'through-turn'
          ? state.turnMessages[command.point.turnId]
          : undefined
      if (command.point.kind === 'through-turn' && upToMessageId === undefined)
        return fail('That turn has no finished Claude reply.')
      frame = {
        kind: 'fork',
        id: commandId,
        sessionId: state.session,
        dir: state.settings['folder'],
        ...(upToMessageId === undefined ? {} : { upToMessageId })
      }
    } else if (
      command.type === 'answer' ||
      command.type === 'reply' ||
      command.type === 'tool-result'
    ) {
      const pending = state.pending[command.request]
      if (pending === undefined) return fail('Request is not open.')
      let result: unknown
      if (command.type === 'tool-result') {
        if (pending.name !== 'host-tool') return fail('Not a host tool.')
        const value = object(command.result)
        if (
          typeof value['text'] !== 'string' ||
          typeof value['failed'] !== 'boolean'
        )
          return fail('Invalid tool result.')
        result = {
          content: hostToolContent({
            text: value['text'],
            images: hostToolImages(value['images'])
          }),
          isError: value['failed']
        }
      } else if (command.type === 'reply') {
        if (
          pending.name !== 'question' ||
          pending.toolInput === undefined ||
          pending.questions === undefined
        )
          return fail('Not a question.')
        const reply = command.reply
        // A decline denies the tool, as Claude's own client does.
        if ('declined' in reply) {
          frame = {
            kind: 'callback-result',
            id: pending.id,
            name: 'permission',
            result: {
              behavior: 'deny',
              message: 'The user declined to answer these questions.'
            }
          }
          return [{ connection: stdio, bytes: bytes(frame) }]
        }
        // Claude keys answers by question text; several options are one
        // comma-joined string. Ids are positions ("1", "2", …).
        const answers: Record<string, string> = {}
        for (const [id, answer] of Object.entries(reply.answers)) {
          const question = pending.questions[Number(id) - 1]
          if (question === undefined || question === '')
            return fail(`Claude asked no question "${id}".`)
          answers[question] = answerParts(answer).join(', ')
        }
        result = {
          behavior: 'allow',
          updatedInput: { ...pending.toolInput, answers }
        }
        frame = {
          kind: 'callback-result',
          id: pending.id,
          name: 'permission',
          result
        }
        return [{ connection: stdio, bytes: bytes(frame) }]
      } else {
        const given = command.answer
        if (
          pending.name !== 'host-tool' &&
          typeof given !== 'string' &&
          given.response !== undefined
        ) {
          frame = {
            kind: 'callback-result',
            id: pending.id,
            name: pending.name === 'question' ? 'permission' : pending.name,
            result: given.response
          }
          return [{ connection: stdio, bytes: bytes(frame) }]
        }
        if (pending.name === 'elicitation') {
          const answer = answerElicitation(
            typeof given === 'string' ? { choiceId: given } : given
          )
          if (answer === null) return fail('Unsupported approval choice.')
          frame = {
            kind: 'callback-result',
            id: pending.id,
            name: pending.name,
            result: answer
          }
          return [{ connection: stdio, bytes: bytes(frame) }]
        }
        if (
          pending.name !== 'permission' ||
          pending.toolUseID === undefined ||
          pending.toolInput === undefined
        )
          return fail('Unsupported answer.')
        if (typeof given !== 'string' && given.choiceId === undefined)
          return fail('Unsupported answer.')
        const answer = answerClaudeApproval({
          choiceId: typeof given === 'string' ? given : given.choiceId,
          ...(typeof given === 'string' ? {} : { note: given.note }),
          toolUseID: pending.toolUseID,
          toolInput: pending.toolInput,
          ...(pending.suggestions === undefined
            ? {}
            : { suggestions: pending.suggestions })
        })
        if (answer === null) return fail('Unsupported approval choice.')
        result = answer.reply
      }
      frame = {
        kind: 'callback-result',
        id: pending.id,
        name: pending.name,
        result
      }
    } else if (command.type === 'compact') {
      // Claude Code compacts on the command `/compact [instructions]`, as a
      // turn. Sent during a turn, it holds it and compacts after that turn.
      if (!state.ready) return { wait: 'agent-ready' }
      return [
        { note: { type: 'compact-requested' } },
        {
          connection: stdio,
          bytes: bytes({
            kind: 'input',
            route: 'prompt',
            message: {
              type: 'user',
              uuid: commandId,
              session_id: state.session ?? '',
              message: {
                role: 'user',
                content:
                  command.instructions === undefined
                    ? '/compact'
                    : `/compact ${command.instructions}`
              },
              parent_tool_use_id: null,
              origin: { kind: 'human' }
            }
          })
        }
      ]
    } else if (
      command.type === 'set-goal' ||
      command.type === 'clear-goal' ||
      command.type === 'pause-goal' ||
      command.type === 'resume-goal'
    ) {
      // Claude Code takes a goal as the command `/goal <condition>`, and
      // clears it with `/goal clear`: each a turn of its own. It has no pause.
      if (command.type === 'pause-goal' || command.type === 'resume-goal')
        return {
          refused: {
            code: 'goal-pause-unsupported',
            kind: 'unsupported-by-provider',
            capability: 'goalPause',
            provider: 'claude',
            message: 'Claude Code cannot pause or resume a goal.'
          }
        }
      if (command.type === 'set-goal' && command.tokenBudget !== undefined)
        return {
          refused: {
            code: 'goal-budget-unsupported',
            kind: 'unsupported-by-provider',
            capability: 'goalTokenBudget',
            provider: 'claude',
            message: 'Claude Code takes no token budget for a goal.'
          }
        }
      if (!state.ready) return { wait: 'agent-ready' }
      if (state.turn !== null)
        return {
          refused: { code: 'turn-running', message: 'A turn is active.' }
        }
      return [
        {
          connection: stdio,
          bytes: bytes({
            kind: 'input',
            route: 'prompt',
            message: {
              type: 'user',
              uuid: commandId,
              session_id: state.session ?? '',
              message: {
                role: 'user',
                content:
                  command.type === 'set-goal'
                    ? `/goal ${command.objective}`
                    : '/goal clear'
              },
              parent_tool_use_id: null,
              origin: { kind: 'human' }
            }
          })
        }
      ]
    } else if (command.type === 'interrupt') {
      if (state.turn === null)
        return {
          refused: { code: 'turn-ended', message: 'No turn is active.' }
        }
      frame = {
        kind: 'control',
        id: `interrupt/${commandId}`,
        method: 'interrupt'
      }
    } else if (
      command.type === 'prompt' ||
      command.type === 'prompt-batch' ||
      command.type === 'steer'
    ) {
      if (command.type !== 'steer' && !state.ready)
        return { wait: 'agent-ready' }
      if (command.type !== 'steer' && state.turn !== null)
        return {
          refused: { code: 'turn-running', message: 'A turn is active.' }
        }
      if (command.type === 'steer' && state.turn === null)
        return fail('No turn is active.')
      // A lone message stays a plain string. Claude runs a command from the
      // start of the last text block, so a handoff in front leaves it intact.
      const content =
        command.type === 'steer' ||
        (command.type === 'prompt' && command.context === undefined)
          ? userContent(command)
          : promptItems(command, userBlocks)
      frame = {
        kind: 'input',
        route: command.type === 'steer' ? 'steer' : 'prompt',
        message: {
          type: 'user',
          uuid: commandId,
          session_id: state.session ?? '',
          message: { role: 'user', content },
          parent_tool_use_id: null,
          origin: { kind: 'human' },
          ...(command.type === 'steer' ? { priority: 'next' } : {})
        }
      }
    } else if (command.type === 'set-host-tools') {
      const clash = clashingServer(
        object(state.settings['mcpServers']),
        state.hostServerName
      )
      if (command.tools.tools.length > 0 && clash !== undefined)
        return {
          refused: {
            code: 'host-tools-name-conflict',
            message: hostNameConflict(state.hostServerName, clash)
          }
        }
      return [
        {
          note: {
            type: 'host-tools-target',
            tools: {
              ...command.tools,
              tools: command.tools.tools.map(tool => ({ ...tool }))
            }
          }
        },
        {
          connection: stdio,
          bytes: bytes({
            kind: 'set-host-tools',
            id: commandId,
            tools: command.tools.tools
          })
        }
      ]
    } else if (command.type === 'set-model') {
      const selection = Catalogue.storedSelection({
        model: command.settings['model'] as string,
        settings: object(command.settings['settings']) as Record<
          string,
          string | boolean
        >
      })
      const fields = ClaudeCatalogue.startFields(selection)
      const controls: unknown[] = [
        {
          kind: 'control',
          id: `model/${commandId}`,
          method: 'setModel',
          value: fields.model,
          selection: { model: selection.model }
        },
        {
          kind: 'control',
          id: `permission/${commandId}`,
          method: 'setPermissionMode',
          value: fields.permissionMode
        },
        {
          kind: 'control',
          id: `flags/${commandId}`,
          method: 'applyFlagSettings',
          value: {
            effortLevel: fields.effort ?? null,
            fastMode: fields.settings?.fastMode ?? null
          },
          selection: { model: selection.model, settings: selection.settings }
        }
      ]
      return controls.map(value => ({
        connection: stdio,
        bytes: bytes(value)
      }))
    } else return fail('Unsupported command.')
    return [{ connection: stdio, bytes: bytes(frame) }]
  }
})
