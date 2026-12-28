import type { JsonValue } from '../../events/values.js'
import type { ApprovalAnswer, ProviderAgent } from '../contract.js'
import { imageData, imageMediaType } from '../image.js'
import { hostToolImages } from '../mcp-result.js'
import { ToolSocket } from '../tool-socket.js'
import { toolApprovalCallback, toolApprovalDecision } from './approval.js'
import { allowTools, harnessKey } from './host-socket.js'
import type { SdkModel } from './model-id.js'
import {
  type CursorSdkModelSelection,
  cursorPermissionLevel,
  tryResolveCursorModelSelection,
  unsupportedCursorSetting
} from './model-selection.js'
import type { Body, Settings, State } from './state.js'
import { bytes, object, stdio } from './state.js'

const isResponse = (
  answer: ApprovalAnswer
): answer is Extract<ApprovalAnswer, { response: JsonValue }> =>
  typeof answer !== 'string' && answer.response !== undefined

const effortOf = (
  settings: Record<string, unknown>
): string | boolean | undefined => {
  const nested = object(settings['settings'])
  const effort = nested['effort']
  return typeof effort === 'string' || typeof effort === 'boolean'
    ? effort
    : undefined
}

const mergeCursorSettings = (
  current: Settings,
  change: Record<string, JsonValue>
): Settings => {
  const { effort: _effort, permission: _permission, ...currentRest } = current
  return {
    ...currentRest,
    ...(typeof change['model'] === 'string' ? { model: change['model'] } : {}),
    settings: {
      ...object(change['settings'])
    } as JsonValue
  }
}

/** Why a prompt or a continue is refused as turn-running. */
const busyMessage = (state: State): string =>
  state.turn === null && state.summarizing !== null
    ? 'A compaction is pending.'
    : 'A turn is active.'

export const createDriver = (
  sdkModels: () => readonly SdkModel[]
): ProviderAgent<State, Body>['driver'] => ({
  // Taken as `context`, and joined here: the SDK has one text per turn.
  handoffAsItem: true,
  encode(state, command, commandId) {
    const fail = (message: string) => ({
      refused: { code: 'cursor-not-ready', message }
    })
    const hosted = ToolSocket.encode(state.socket, command)
    if (hosted !== undefined) return hosted
    if (command.type === 'set-host-tools')
      return [
        {
          note: {
            type: 'cursor-host-tools',
            tools: {
              ...command.tools,
              tools: command.tools.tools.map(tool => ({ ...tool }))
            }
          }
        }
      ]
    if (command.type === 'fork')
      return {
        refused: {
          code: 'fork-unsupported',
          kind: 'unsupported-by-provider',
          capability: 'fork',
          provider: 'cursor',
          message: 'Cursor cannot fork a session.'
        }
      }
    if (command.type === 'answer') {
      if (state.pending[command.request] === undefined)
        return fail('Request is not open.')
      const vendorId = state.requests[command.request]
      if (vendorId === undefined) return fail('Request is not open.')
      const name = state.callbackNames[command.request]
      if (name === undefined) return fail('Request is not an approval.')
      const answer = command.answer
      let result: JsonValue
      if (isResponse(answer)) result = answer.response
      else if (name !== toolApprovalCallback)
        // Only the tool approval has choices.
        return fail('Approval answers must include response.')
      else {
        const decision = toolApprovalDecision(answer)
        if (decision === null) return fail('Unknown approval choice.')
        result = decision
      }
      return [
        {
          connection: stdio,
          bytes: bytes({
            kind: 'callback-result',
            id: vendorId,
            name,
            result
          })
        }
      ]
    }
    if (command.type === 'steer') {
      if (state.turn === null) return fail('No turn is active.')
      return [
        {
          connection: stdio,
          bytes: bytes({
            kind: 'steer',
            commandId,
            sessionKey: state.sessionId,
            text: command.text
          })
        }
      ]
    }
    if (command.type === 'interrupt') {
      return [
        {
          connection: stdio,
          bytes: bytes({
            kind: 'interrupt',
            sessionKey: state.sessionId
          })
        }
      ]
    }
    if (command.type === 'tool-result') {
      const vendorId = state.requests[command.request]
      if (vendorId === undefined) return fail('Request is not open.')
      const value = object(command.result)
      if (
        typeof value['text'] !== 'string' ||
        typeof value['failed'] !== 'boolean'
      )
        return fail('Invalid tool result.')
      const images = hostToolImages(value['images'])
      return [
        {
          connection: stdio,
          bytes: bytes({
            kind: 'tool-result',
            id: vendorId,
            text: value['text'],
            failed: value['failed'],
            ...(images.length === 0 ? {} : { images })
          })
        }
      ]
    }
    if (command.type === 'set-model') {
      const invalid = unsupportedCursorSetting(command.settings)
      if (invalid !== undefined) return { refused: invalid }
      const model = command.settings['model']
      if (
        model !== undefined &&
        (typeof model !== 'string' || model.trim().length === 0)
      )
        return fail('Invalid model.')
      const merged = mergeCursorSettings(
        state.settings,
        command.settings as Record<string, JsonValue>
      )
      if (
        cursorPermissionLevel(state.settings) !== cursorPermissionLevel(merged)
      )
        return {
          refused: {
            code: 'restart-required',
            message:
              'Cursor applies this permission level when the agent starts, so the agent restarts with it.'
          }
        }
      return [
        {
          note: {
            type: 'cursor-settings',
            settings: merged as JsonValue
          }
        }
      ]
    }
    if (command.type === 'compact') {
      // Always tried: the SDK's summarize() throws while a run is active,
      // and that refusal comes back in its own words.
      // One at a time: a second would take over the first's mark, and the
      // first would never be answered.
      if (state.summarizing !== null)
        return {
          refused: {
            code: 'turn-running',
            message: 'A compaction is pending.'
          }
        }
      if (!state.opened) return { wait: 'agent-ready' }
      return [
        // Marks the summarize as pending before the request goes out.
        { note: { type: 'cursor-summarize' } },
        {
          connection: stdio,
          bytes: bytes({
            kind: 'summarize',
            commandId,
            sessionKey: state.sessionId
          })
        }
      ]
    }
    if (command.type === 'continue') {
      if (
        state.turn !== null ||
        state.continuing !== null ||
        state.summarizing !== null
      )
        return {
          refused: {
            code: 'turn-running',
            kind: 'invalid-request',
            message: busyMessage(state)
          }
        }
      if (!state.opened) return { wait: 'agent-ready' }
      const invalid = unsupportedCursorSetting(state.settings)
      if (invalid !== undefined) return { refused: invalid }
      const effort = effortOf(state.settings)
      const resolved: CursorSdkModelSelection | undefined =
        tryResolveCursorModelSelection(
          state.modelId,
          state.settings,
          sdkModels()
        )
      const tools = allowTools(state, state.nextTools ?? state.tools)
      const harness = harnessKey(state, state.nextTools ?? state.tools)
      // No text goes with it: the SDK carries on from the turn's last
      // saved step, and refuses by itself when it has nothing to carry on.
      return [
        {
          connection: stdio,
          bytes: bytes({
            kind: 'continue',
            commandId,
            sessionKey: state.sessionId,
            turnId: command.turn.turnId,
            modelId: state.modelId,
            ...(effort === undefined ? {} : { effort }),
            ...(resolved === undefined ? {} : { model: resolved }),
            ...(tools.length || harness !== undefined
              ? {
                  host: {
                    tools: tools.map(({ name, description, inputSchema }) => ({
                      name,
                      description,
                      inputSchema
                    })),
                    ...(harness === undefined ? {} : { harness })
                  }
                }
              : {})
          })
        }
      ]
    }
    if (command.type === 'prompt') {
      if (
        state.turn !== null ||
        state.continuing !== null ||
        state.summarizing !== null
      )
        return {
          refused: { code: 'turn-running', message: busyMessage(state) }
        }
      if (!state.opened) return { wait: 'agent-ready' }
      const appended =
        state.context !== null && state.context.length > 0
          ? state.context
          : null
      // Cursor's SDK takes one text per turn, so the appended system prompt
      // and a pending handoff can only go in front of the message's text.
      const text = [appended, command.context, command.text]
        .filter(
          (part): part is string => typeof part === 'string' && part.length > 0
        )
        .join('\n\n')
      const invalid = unsupportedCursorSetting(state.settings)
      if (invalid !== undefined) return { refused: invalid }
      const effort = effortOf(state.settings)
      const resolved: CursorSdkModelSelection | undefined =
        tryResolveCursorModelSelection(
          state.modelId,
          state.settings,
          sdkModels()
        )
      const offered = allowTools(state, state.nextTools ?? state.tools)
      const harness = harnessKey(state, state.nextTools ?? state.tools)
      return [
        {
          connection: stdio,
          bytes: bytes({
            kind: 'prompt',
            commandId,
            sessionKey: state.sessionId,
            text,
            ...(command.images?.length
              ? {
                  images: command.images.map(image => ({
                    data: imageData(image),
                    mimeType: imageMediaType(image)
                  }))
                }
              : {}),
            modelId: state.modelId,
            ...(effort === undefined ? {} : { effort }),
            ...(resolved === undefined ? {} : { model: resolved }),
            ...(appended === null ? {} : { usedAppendedContext: true }),
            ...(offered.length || harness !== undefined
              ? {
                  host: {
                    tools: offered.map(
                      ({ name, description, inputSchema }) => ({
                        name,
                        description,
                        inputSchema
                      })
                    ),
                    ...(harness === undefined ? {} : { harness })
                  }
                }
              : {})
          })
        }
      ]
    }
    return fail('Unsupported command.')
  }
})
