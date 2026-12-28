import type { SessionEventInput, TurnStartedBy } from '../../events/schema.js'
import type { JsonValue } from '../../events/values.js'
import { decodeJsonLines } from '../../keeper/json-lines.js'
import {
  type MessageAnchor,
  opId,
  type RequestId,
  requestId,
  sourceKey
} from '../../keeper/record.js'
import type { HostToolCaller } from '../../manager/tools.js'
import type { FoldOutput, ProviderAgent } from '../contract.js'
import { harnessOptionsFor } from '../harness-options.js'
import { confirmPrompt } from '../prompt-confirmation.js'
import { toolIdFor } from '../tool-id.js'
import { ToolSocket } from '../tool-socket.js'
import { toolApprovalCallback, toolApprovalChoices } from './approval.js'
import {
  completeItems,
  completeOpenTools,
  cursorTurnModel,
  flushPendingTurnUsage,
  type ItemState,
  itemState,
  mapCursorUpdate,
  trackToolLifecycle,
  type Update
} from './events.js'
import { CursorFailure } from './failure.js'
import {
  allowTools,
  harnessKey,
  hostServerFrame,
  servedSet,
  socketOwns
} from './host-socket.js'
import { cursorPermissionLevel } from './model-selection.js'
import type { Body, Settings, State } from './state.js'
import { bytes, object, stdio } from './state.js'

const send = (actionId: string, frame: unknown): FoldOutput<Body> => ({
  type: 'send',
  actionId,
  connection: stdio,
  bytes: bytes(frame)
})

const appendFromSettings = (settings: Settings): string | null => {
  const value = settings['appendSystemPrompt']
  return typeof value === 'string' && value.length > 0 ? value : null
}

const compactionAttemptIdFromAnchor = (anchor: MessageAnchor): string =>
  `compaction:${anchor.incarnation}:${anchor.seq}:${anchor.byteOffset}`

const recordTask = (state: State, update: Update): void => {
  if (update.callId === undefined) return
  if (update.toolCall?.type === 'task') {
    if (update.type === 'tool-call-started') state.tasks.add(update.callId)
    if (update.type === 'tool-call-completed') state.tasks.delete(update.callId)
  }
  const child = update.taskUpdate
  if (
    update.type === 'tool-call-delta' &&
    child?.type === 'tool-call-started' &&
    child.callId !== undefined
  ) {
    state.helperCalls.set(child.callId, update.callId)
  }
}

const resolveCaller = (
  state: State,
  callingSessionId: string | undefined,
  toolCallId: string | undefined
): HostToolCaller => {
  const mappedHelper =
    toolCallId === undefined ? undefined : state.helperCalls.get(toolCallId)
  if (mappedHelper !== undefined) {
    if (callingSessionId !== undefined)
      state.helpers.set(callingSessionId, mappedHelper)
    return { kind: 'helper', helperId: mappedHelper }
  }
  if (callingSessionId === undefined) return { kind: 'unknown' }
  if (callingSessionId === state.agentId) return { kind: 'agent' }
  const knownHelper = state.helpers.get(callingSessionId)
  if (knownHelper !== undefined)
    return { kind: 'helper', helperId: knownHelper }
  if (state.tasks.size === 0) return { kind: 'agent' }
  if (state.tasks.size === 1) {
    const singleTask = state.tasks.values().next().value
    if (singleTask !== undefined) {
      state.helpers.set(callingSessionId, singleTask)
      return { kind: 'helper', helperId: singleTask }
    }
  }
  return { kind: 'unknown' }
}

const cursorEvents = (
  anchor: MessageAnchor,
  sessionId: string,
  turnId: string,
  model: string,
  update: Update,
  hostNames: Set<string>,
  items: ItemState,
  toolTurn: Pick<State, 'activeTools' | 'finishedTools' | 'startedTools'>,
  helperId?: string
): FoldOutput<Body>[] => {
  const out: FoldOutput<Body>[] = []
  let events: SessionEventInput[]
  try {
    events = mapCursorUpdate(
      sessionId,
      turnId,
      model,
      update,
      hostNames,
      helperId,
      items,
      {
        compactionAttemptId: () => compactionAttemptIdFromAnchor(anchor),
        deferMainTurnUsageCost: true
      }
    )
  } catch {
    return out
  }
  if (events.length === 0) return out
  for (const event of events) {
    if (
      event.type === 'tool.completed' &&
      toolTurn.finishedTools.has(event.toolCallId)
    )
      continue
    // Cursor can announce a running call again; the turn keeps its first start.
    if (event.type === 'tool.started') {
      if (toolTurn.startedTools.has(event.toolCallId)) continue
      toolTurn.startedTools.add(event.toolCallId)
    }
    trackToolLifecycle(toolTurn.activeTools, toolTurn.finishedTools, event)
    const { sessionId: _s, ...rest } = event
    if (rest.type === 'text.completed' || rest.type === 'reasoning.completed') {
      const itemId = String(rest.itemId ?? '')
      out.push({
        type: 'final',
        vendorItemId: itemId,
        key: sourceKey({ anchor, kind: 'final', vendorId: itemId }),
        event: rest
      })
      continue
    }
    const vendorId =
      'toolCallId' in rest && typeof rest.toolCallId === 'string'
        ? rest.toolCallId
        : undefined
    out.push({
      type: 'event',
      ...('itemId' in rest && typeof rest.itemId === 'string'
        ? { vendorItemId: rest.itemId }
        : {}),
      key:
        vendorId === undefined
          ? sourceKey({ anchor, kind: rest.type })
          : sourceKey({ anchor, kind: rest.type, vendorId }),
      event: rest as SessionEventInput
    })
  }
  return out
}

const safeSettings = (settings: Record<string, unknown>): Settings => {
  const result: Settings = {}
  if (settings['harnessOptions'] !== undefined)
    result['harnessOptions'] = { cursor: harnessOptionsFor(settings, 'cursor') }
  if (typeof settings['folder'] === 'string')
    result['folder'] = settings['folder']
  if (typeof settings['model'] === 'string') result['model'] = settings['model']
  if (typeof settings['appendSystemPrompt'] === 'string')
    result['appendSystemPrompt'] = settings['appendSystemPrompt']
  result['settings'] = object(settings['settings']) as JsonValue
  const servers = object(settings['mcpServers'])
  result['mcpServers'] = Object.fromEntries(
    Object.entries(servers).map(([name, config]) => {
      const entry = object(config)
      return [
        name,
        {
          command: entry['command'],
          ...(Array.isArray(entry['args']) ? { args: entry['args'] } : {}),
          ...(entry['type'] === 'stdio' ? { type: 'stdio' } : {})
        }
      ]
    })
  ) as JsonValue
  return result
}

/**
 * The `source` attribute of Cursor's own markup opening a message it sends
 * itself, `<system_notification source="goal">`, read exactly; null when
 * the message doesn't open with that tag.
 */
const cursorSource = (text: string): string | null =>
  /^<system_notification source="([^"]*)">/.exec(text)?.[1] ?? null

/** A message Cursor appends that is one of Hyper's own steers. */
const isSteer = (state: State, text: string): boolean =>
  Object.values(state.steerTexts).includes(text) ||
  (cursorSource(text) === null && Object.keys(state.steers).length > 0)

const forgetSteer = (state: State, commandId: string) => {
  delete state.steers[commandId]
  delete state.steerTexts[commandId]
}

export const createFold = (): ProviderAgent<State, Body>['fold'] => ({
  initial(input) {
    const settings =
      input.mode === 'continue'
        ? input.body.settings
        : safeSettings(input.settings)
    const tools =
      input.mode === 'continue'
        ? (input.body.currentTools ?? input.body.tools)
        : input.tools.tools.map(tool => ({ ...tool }))
    // A running worker taken over without a saved socket predates Hyper's
    // MCP server: it has none, so all its host tools stay custom tools.
    const host =
      input.tools.name !== undefined &&
      input.socketRoot !== undefined &&
      (input.mode !== 'continue' || input.body.socket !== undefined)
        ? { name: input.tools.name, server: input.tools.name }
        : null
    const modelId =
      input.mode === 'continue'
        ? input.body.modelId
        : typeof settings['model'] === 'string'
          ? settings['model']
          : 'composer-2.5'
    const state: State = {
      bytes: [],
      anchor: null,
      outBytes: [],
      outAnchor: null,
      settings,
      tools,
      nextTools:
        input.mode === 'continue' ? (input.body.nextTools ?? null) : null,
      agentId:
        input.mode === 'continue'
          ? input.body.agentId
          : input.mode === 'resume'
            ? (input.body?.agentId ?? null)
            : null,
      resume: input.mode === 'resume' ? input.resume.vendorSessionId : null,
      turn: null,
      continuing: null,
      summarizing: null,
      modelId,
      steers: {},
      items: itemState(),
      hostNames: new Set(tools.map(tool => tool.name)),
      tasks: new Set(),
      helpers: new Map(),
      helperCalls: new Map(),
      pending: {},
      requests: {},
      callbackNames: {},
      opened: input.mode === 'continue',
      reportedVendorSession:
        input.mode === 'continue' || input.mode === 'resume',
      context:
        input.mode === 'continue'
          ? input.body.context
          : input.mode === 'resume'
            ? input.body === null
              ? appendFromSettings(settings)
              : input.body.context
            : appendFromSettings(settings),
      interruptReason: null,
      sessionId: input.sessionId,
      activeTools: {},
      finishedTools: new Set(),
      startedTools: new Set(),
      host,
      socket:
        input.mode === 'continue'
          ? (input.body.socket ?? ToolSocket.initial())
          : ToolSocket.initial(),
      run: null,
      steerTexts: {}
    }
    const hostServer =
      host === null
        ? undefined
        : hostServerFrame({
            incarnation: input.incarnation,
            nodeBinary: input.nodeBinary,
            tools: input.tools,
            ...(input.socketRoot === undefined
              ? {}
              : { socketRoot: input.socketRoot })
          })
    const harness = harnessKey(state, tools)
    const offered = allowTools(state, tools)
    return {
      state,
      out:
        input.mode === 'continue'
          ? []
          : [
              send('open', {
                kind: 'open',
                sessionKey: input.sessionId,
                cwd: settings['folder'] ?? input.folder,
                modelId,
                harnessOptions: harnessOptionsFor(settings, 'cursor'),
                permission: cursorPermissionLevel(settings),
                mcpServers: settings['mcpServers'],
                ...(state.resume === null
                  ? {}
                  : { vendorSessionId: state.resume }),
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
                  : {}),
                ...(hostServer === undefined ? {} : { hostServer })
              }),
              ...(state.resume === null
                ? []
                : [
                    {
                      type: 'resume-status' as const,
                      status: 'pending-first-turn' as const
                    }
                  ])
            ]
    }
  },
  apply(state, entry, context) {
    const out: FoldOutput<Body>[] =
      state.host === null
        ? []
        : [
            ...ToolSocket.apply(
              state.socket,
              servedSet(state),
              { turnId: state.turn, helperId: null, caller: null },
              entry,
              context
            )
          ]
    const finishText = (turn: string, anchor: MessageAnchor) => {
      for (const event of completeItems(state.sessionId, turn, state.items)) {
        const itemId = String(event.itemId ?? '')
        out.push({
          type: 'final',
          vendorItemId: itemId,
          key: sourceKey({ anchor, kind: 'final', vendorId: itemId }),
          event
        })
      }
    }
    const finishUsage = (
      turn: string,
      anchor: MessageAnchor,
      reported?: string
    ) => {
      for (const event of flushPendingTurnUsage(
        state.sessionId,
        turn,
        reported ?? state.items.reportedTurnModel ?? state.modelId,
        state.items
      ))
        out.push({
          type: 'event',
          key: sourceKey({ anchor, kind: event.type }),
          event
        })
    }
    if (entry.kind === 'exit') {
      // The worker is gone: it will answer no pending summarize.
      state.summarizing = null
      if (state.turn !== null) {
        finishUsage(state.turn, context.anchorAt(0))
        finishText(state.turn, context.anchorAt(0))
      }
      return { state, out }
    }
    if (entry.kind === 'note') {
      let record: Record<string, unknown> | null = null
      try {
        record = object(JSON.parse(Buffer.from(entry.bytes).toString('utf8')))
      } catch {
        return { state, out }
      }
      if (
        record['type'] === 'interrupt-intent' &&
        record['reason'] === 'stop'
      ) {
        if (state.turn !== null) state.interruptReason = 'stop'
        return { state, out }
      }
      const note = object(record['note'])
      if (
        record['type'] === 'command-note' &&
        typeof record['commandId'] === 'string' &&
        note['type'] === 'cursor-host-tools'
      ) {
        const tools = note[
          'tools'
        ] as import('../../events/values.js').DeclaredToolSet
        state.nextTools = tools.tools.map(tool => ({ ...tool }))
        out.push({
          type: 'host-tools-result',
          commandId: record['commandId'],
          tools,
          result: { kind: 'applied' }
        })
      }
      // Keeper refused the request's write: the worker never saw it.
      if (
        record['type'] === 'command-write-refused' &&
        record['commandId'] === state.summarizing
      )
        state.summarizing = null
      // A summarize is pending from this note on. The host folds a
      // command's note before it writes the request and before it takes the
      // next command, so the driver refuses a prompt or a continue from here
      // until the SDK answers.
      if (
        record['type'] === 'command-note' &&
        typeof record['commandId'] === 'string' &&
        note['type'] === 'cursor-summarize'
      )
        state.summarizing = record['commandId']
      if (
        record['type'] === 'command-note' &&
        note['type'] === 'cursor-settings' &&
        note['settings'] !== null &&
        typeof note['settings'] === 'object' &&
        !Array.isArray(note['settings'])
      ) {
        const merged = note['settings'] as Settings
        state.settings = merged
        if (typeof merged['model'] === 'string') state.modelId = merged['model']
        if (typeof record['commandId'] === 'string')
          out.push({
            type: 'settings-result',
            commandId: record['commandId'],
            result: {
              kind: 'applied',
              reported: {
                model: state.modelId,
                settings: state.settings['settings'] ?? {}
              }
            }
          })
      }
      return { state, out }
    }
    // The request did not reach the worker whole, so no answer will come.
    // It is the command's second action, after the note.
    if (
      entry.kind === 'write-outcome' &&
      state.summarizing !== null &&
      entry.outcome !== 'written' &&
      entry.opId === opId.command(context.incarnation, state.summarizing, 1)
    )
      state.summarizing = null
    const isOut = entry.kind === 'bytes' && entry.dir === 'out'
    const decoder = isOut
      ? { bytes: state.outBytes, anchor: state.outAnchor }
      : state
    const messages = decodeJsonLines(
      decoder,
      entry,
      context,
      isOut ? 'out' : 'in'
    )
    if (isOut) {
      state.outBytes = decoder.bytes
      state.outAnchor = decoder.anchor
    }
    /** The pending continue ends here, refused: no turn, and the reason. */
    const rejectContinue = (error: unknown) => {
      if (state.continuing === null) return
      const { commandId } = state.continuing
      state.continuing = null
      const code = object(error)['code']
      out.push({
        type: 'prompt-rejected',
        commandId,
        failure: CursorFailure.refusal('cursor-continue-refused', error, {
          sessionId: state.sessionId,
          // The SDK's own "nothing to continue" answers.
          ...(typeof code === 'string' && code.startsWith('resume_')
            ? { kind: 'invalid-request' as const }
            : {})
        })
      })
    }
    const startTurn = (
      turn: string,
      anchor: MessageAnchor,
      startedBy?: TurnStartedBy
    ) => {
      // A vendor continuation shares the worker's current run and tool set.
      if (startedBy?.kind !== 'vendor' && state.nextTools !== null) {
        state.tools = state.nextTools
        state.hostNames = new Set(state.tools.map(tool => tool.name))
        state.nextTools = null
      }
      state.turn = turn
      state.items = itemState()
      state.activeTools = {}
      state.finishedTools = new Set()
      state.startedTools = new Set()
      if (startedBy?.kind !== 'vendor')
        state.run = { turn, vendorTurns: 0, turnEnded: false }
      out.push(
        startedBy?.kind === 'vendor'
          ? { type: 'turn-started', turnId: turn }
          : { type: 'turn-started', turnId: turn, commandId: turn }
      )
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'turn.started', vendorId: turn }),
        event: {
          type: 'turn.started',
          turnId: turn,
          ...(startedBy === undefined ? {} : { startedBy })
        }
      })
      if (!state.reportedVendorSession && typeof state.agentId === 'string') {
        state.reportedVendorSession = true
        out.push({
          type: 'vendor-session',
          resume: { vendorSessionId: state.agentId }
        })
      }
    }
    /**
     * Cursor started a turn by itself inside the run (a goal continuation):
     * the turn before it ends there, and this one carries Cursor's message.
     */
    const startVendorTurn = (text: string, anchor: MessageAnchor) => {
      const previous = state.turn
      const run = state.run
      if (previous === null || run === null) return
      finishUsage(previous, anchor)
      finishText(previous, anchor)
      out.push(
        {
          type: 'event',
          key: sourceKey({
            anchor,
            kind: 'turn.completed',
            vendorId: previous
          }),
          event: {
            type: 'turn.completed',
            turnId: previous,
            outcome: 'completed'
          }
        },
        { type: 'turn-ended', turnId: previous, settled: false }
      )
      run.vendorTurns += 1
      const turn = `${run.turn}/vendor-${run.vendorTurns}`
      startTurn(turn, anchor, {
        kind: 'vendor',
        cause: { what: cursorSource(text) === 'goal' ? 'goal' : 'other' }
      })
      out.push({
        type: 'event',
        key: sourceKey({ anchor, kind: 'message.user', vendorId: turn }),
        event: {
          type: 'message.user',
          turnId: turn,
          text,
          steer: false,
          sentBy: { kind: 'vendor' }
        }
      })
    }
    for (const { anchor, value, replayFrom } of messages) {
      if (!isOut)
        out.push({
          type: 'raw',
          key: sourceKey({ anchor, kind: 'raw' }),
          frame: value as JsonValue
        })
      try {
        const frame = object(value)
        if (isOut) {
          if (
            frame['kind'] === 'prompt' &&
            typeof frame['commandId'] === 'string'
          ) {
            if (frame['usedAppendedContext'] === true) state.context = null
            if (typeof frame['modelId'] === 'string')
              state.modelId = frame['modelId']
            startTurn(frame['commandId'], anchor)
          }
          // A continue starts no turn by being written: the SDK accepts or
          // refuses it first.
          if (
            frame['kind'] === 'continue' &&
            typeof frame['commandId'] === 'string' &&
            typeof frame['turnId'] === 'string'
          ) {
            if (typeof frame['modelId'] === 'string')
              state.modelId = frame['modelId']
            state.continuing = {
              commandId: frame['commandId'],
              turnId: frame['turnId']
            }
          }
          if (
            frame['kind'] === 'steer' &&
            typeof frame['commandId'] === 'string'
          ) {
            state.steers[frame['commandId']] = state.turn ?? true
            if (typeof frame['text'] === 'string')
              state.steerTexts[frame['commandId']] = frame['text']
          }
          continue
        }
        if (
          (frame['kind'] === 'continue-started' ||
            frame['kind'] === 'continue-refused') &&
          state.continuing !== null &&
          frame['commandId'] === state.continuing.commandId
        ) {
          if (frame['kind'] === 'continue-started') {
            const { commandId, turnId } = state.continuing
            state.continuing = null
            if (state.turn === null)
              startTurn(commandId, anchor, { kind: 'continue', turnId })
            // A turn is already open, which the SDK should not allow. It is
            // left as it is, and the worker's claim is reported.
            else
              out.push({
                type: 'problem',
                failure: CursorFailure.refusal('cursor-worker-failed', frame, {
                  message:
                    'Cursor reported a continued turn while another turn was open.',
                  sessionId: state.sessionId
                }),
                options: ['restart-agent']
              })
          } else rejectContinue(frame['error'])
          continue
        }
        if (
          frame['kind'] === 'resume-status' &&
          frame['status'] === 'missing'
        ) {
          const message = frame['message']
          const code = frame['code']
          out.push({
            type: 'resume-status',
            status: 'missing',
            failure: CursorFailure.refusal(
              'resume-target-missing',
              frame['error'],
              {
                kind: 'conversation-missing',
                sessionId: state.sessionId,
                ...(typeof code === 'string' || typeof code === 'number'
                  ? { vendorCode: code }
                  : {}),
                message:
                  typeof message === 'string' && message.length > 0
                    ? message
                    : 'Cursor could not find the saved conversation.'
              }
            )
          })
        } else if (
          frame['kind'] === 'summarize-refused' &&
          typeof frame['commandId'] === 'string'
        ) {
          // The SDK would not summarize: nothing started. Its words go out
          // as the failed attempt of the command that asked.
          if (state.summarizing === frame['commandId']) state.summarizing = null
          const attemptId = compactionAttemptIdFromAnchor(anchor)
          const asked = {
            commandId: frame['commandId'],
            trigger: 'manual' as const
          }
          out.push(
            {
              type: 'event',
              key: sourceKey({ anchor, kind: 'compaction.started' }),
              event: {
                type: 'compaction.started',
                turnId: null,
                attemptId,
                ...asked
              }
            },
            {
              type: 'event',
              key: sourceKey({ anchor, kind: 'compaction.finished' }),
              event: {
                type: 'compaction.finished',
                turnId: null,
                attemptId,
                outcome: 'failed',
                message:
                  typeof frame['message'] === 'string'
                    ? frame['message']
                    : null,
                ...asked,
                ...(frame['busy'] === true
                  ? { refusal: 'turn-running' as const }
                  : {})
              }
            }
          )
        } else if (
          frame['kind'] === 'summarize-started' &&
          typeof frame['commandId'] === 'string' &&
          state.turn === null
        ) {
          // The SDK took the request: its run is this command's turn.
          const turn = frame['commandId']
          if (state.summarizing === turn) state.summarizing = null
          state.turn = turn
          state.items = itemState()
          state.activeTools = {}
          state.finishedTools = new Set()
          state.startedTools = new Set()
          out.push(
            { type: 'turn-started', turnId: turn, commandId: turn },
            {
              type: 'event',
              key: sourceKey({ anchor, kind: 'turn.started', vendorId: turn }),
              event: { type: 'turn.started', turnId: turn }
            }
          )
        } else if (
          frame['kind'] === 'opened' &&
          typeof frame['agentId'] === 'string'
        ) {
          state.agentId = frame['agentId']
          state.opened = true
          if (state.resume !== null) {
            state.reportedVendorSession = true
            out.push({
              type: 'vendor-session',
              resume: { vendorSessionId: frame['agentId'] }
            })
            out.push({
              type: 'resume-status',
              status: state.agentId === state.resume ? 'confirmed' : 'unknown'
            })
          }
        } else if (frame['kind'] === 'delta') {
          if (
            typeof frame['commandId'] === 'string' &&
            frame['commandId'] === state.turn
          )
            confirmPrompt(
              out,
              anchor,
              frame['commandId'],
              frame['commandId'],
              value as JsonValue
            )
          const onDelta = frame['onDelta']
          const update = (
            onDelta !== null &&
            typeof onDelta === 'object' &&
            !Array.isArray(onDelta) &&
            'update' in onDelta
              ? onDelta['update']
              : frame['update']
          ) as Update
          if (update !== null && typeof update === 'object')
            recordTask(state, update)
          if (
            update?.type === 'user-message-appended' &&
            state.turn !== null &&
            state.run?.turnEnded === true
          ) {
            state.run.turnEnded = false
            const text = update.userMessage?.text
            if (typeof text === 'string' && !isSteer(state, text))
              startVendorTurn(text, anchor)
          }
          if (update?.type === 'turn-ended' && state.run !== null)
            state.run.turnEnded = true
          // A 'harness' host tool call is shown by Hyper's MCP server.
          if (state.turn !== null && !socketOwns(state, update))
            out.push(
              ...cursorEvents(
                anchor,
                state.sessionId,
                state.turn,
                state.modelId,
                update,
                state.hostNames,
                state.items,
                state
              )
            )
        } else if (
          frame['kind'] === 'turn-usage-cost' &&
          state.turn !== null &&
          typeof frame['cost'] === 'number'
        ) {
          out.push(
            ...cursorEvents(
              anchor,
              state.sessionId,
              state.turn,
              state.modelId,
              { type: 'turn-ended', cost: frame['cost'] },
              state.hostNames,
              state.items,
              state
            )
          )
        } else if (
          frame['kind'] === 'callback' &&
          typeof frame['id'] === 'string'
        ) {
          const id = frame['id']
          const request = requestId({
            incarnation: context.incarnation,
            connection: stdio,
            vendorRequestId: id,
            firstSeen: anchor
          })
          state.requests[request] = id
          if (frame['name'] === 'host-tool') {
            const commandId = object(frame['input'])['commandId']
            if (typeof commandId === 'string' && commandId === state.turn)
              confirmPrompt(
                out,
                anchor,
                commandId,
                commandId,
                value as JsonValue
              )
            const input = object(frame['input'])
            const tool = String(input['tool'] ?? '')
            const toolCallId =
              typeof input['toolCallId'] === 'string'
                ? input['toolCallId']
                : undefined
            const callingSessionId =
              typeof input['callingSessionId'] === 'string'
                ? input['callingSessionId']
                : undefined
            const caller = resolveCaller(state, callingSessionId, toolCallId)
            const callId = String(input['toolCallId'] ?? id)
            const helperIdForTool =
              caller.kind === 'helper' ? caller.helperId : null
            state.pending[request] = { turnId: state.turn }
            if (!state.finishedTools.has(callId))
              state.activeTools[callId] = { helperId: helperIdForTool }
            out.push({
              type: 'request-opened',
              request,
              what: {
                kind: 'tool-call',
                origin: {
                  turnId: state.turn,
                  helperId: caller.kind === 'helper' ? caller.helperId : null,
                  caller: caller.kind === 'unknown' ? null : caller
                },
                callId,
                tool,
                ...(() => {
                  const id = toolIdFor(state.tools, tool)
                  return id === undefined ? {} : { toolId: id }
                })(),
                ...(state.tools.some(item => item.name === tool)
                  ? {}
                  : { available: false }),
                schemaVersion:
                  state.tools.find(item => item.name === tool)?.schemaVersion ??
                  1,
                input: (input['input'] ?? {}) as JsonValue
              }
            })
          } else {
            const name = String(frame['name'] ?? 'callback')
            const input = object(frame['input'])
            const toolCallId =
              typeof input['toolCallId'] === 'string'
                ? input['toolCallId']
                : undefined
            const caller = resolveCaller(state, undefined, toolCallId)
            const approvalTitle =
              name === toolApprovalCallback
                ? `Cursor tool approval (${String(input['kind'] ?? 'unknown')})`
                : name || 'Callback'
            state.pending[request] = { turnId: state.turn }
            state.callbackNames[request] = name
            out.push({
              type: 'request-opened',
              request,
              what: {
                kind: 'approval',
                origin: {
                  turnId: state.turn,
                  helperId: caller.kind === 'helper' ? caller.helperId : null,
                  caller: caller.kind === 'unknown' ? null : caller
                },
                subject: {
                  type: 'approval.requested',
                  approvalId: request,
                  ...(state.turn === null ? {} : { turnId: state.turn }),
                  subject: { kind: 'other', title: approvalTitle },
                  request: (frame['input'] ?? value) as JsonValue,
                  choices:
                    name === toolApprovalCallback ? toolApprovalChoices : []
                }
              }
            })
          }
        } else if (
          frame['kind'] === 'callback-disposition' &&
          typeof frame['id'] === 'string'
        ) {
          const request = Object.entries(state.requests).find(
            ([, vendor]) => vendor === frame['id']
          )?.[0] as RequestId | undefined
          if (request !== undefined) {
            out.push({
              type: 'reply-disposition',
              request,
              status: frame['status'] as 'accepted' | 'rejected' | 'cancelled'
            })
            if (frame['status'] === 'accepted') {
              delete state.pending[request]
              delete state.callbackNames[request]
              out.push({ type: 'request-closed', request, how: 'answered' })
            }
          }
        } else if (
          frame['kind'] === 'steer-unknown' &&
          typeof frame['commandId'] === 'string'
        ) {
          const commandId = frame['commandId']
          if (state.steers[commandId]) forgetSteer(state, commandId)
          const error = frame['error']
          const message = object(error)['message']
          out.push({
            type: 'steer-unknown',
            commandId,
            failure: {
              code: 'steer-outcome-unknown',
              message:
                typeof message === 'string'
                  ? message
                  : 'Cursor did not confirm whether the steer was delivered.',
              raw: error as JsonValue
            }
          })
        } else if (
          frame['kind'] === 'steer-result' &&
          typeof frame['commandId'] === 'string'
        ) {
          const commandId = frame['commandId']
          if (state.steers[commandId]) {
            if (
              frame['outcome'] === 'accepted' ||
              frame['outcome'] === 'missed'
            ) {
              out.push({
                type: 'steer-result',
                commandId,
                outcome: frame['outcome']
              })
              if (frame['outcome'] === 'accepted') {
                const turnId = state.steers[commandId]
                out.push({
                  type: 'steer-delivered',
                  commandId,
                  ...(typeof turnId === 'string' ? { turnId } : {})
                })
                forgetSteer(state, commandId)
              } else if (frame['outcome'] === 'missed') {
                forgetSteer(state, commandId)
              }
            } else {
              forgetSteer(state, commandId)
              out.push({
                type: 'steer-unknown',
                commandId,
                failure: {
                  code: 'steer-outcome-unknown',
                  message:
                    'Cursor did not report whether the steer was delivered.',
                  raw: frame as JsonValue
                }
              })
            }
          }
        } else if (
          frame['kind'] === 'turn-finished' &&
          state.continuing !== null &&
          state.turn === null
        ) {
          // Only a turn's own run sends this. With a continue unanswered and
          // no turn begun it is the continue's answer; left pending, the
          // session would refuse every later turn. A worker `error` frame is
          // not taken this way: it names no command and also follows a
          // failed cancel, open or steer.
          rejectContinue(
            frame['error'] ?? { message: 'Cursor did not continue the turn.' }
          )
        } else if (frame['kind'] === 'turn-finished' && state.turn !== null) {
          const turn = state.turn
          finishUsage(turn, anchor, cursorTurnModel(frame['result']))
          finishText(turn, anchor)
          const status = String(frame['status'] ?? '')
          const succeeded = status === 'finished'
          const outcome = succeeded
            ? 'completed'
            : state.interruptReason === 'stop'
              ? 'stopped'
              : 'failed'
          if (outcome !== 'completed') {
            for (const request of Object.keys(state.pending) as RequestId[]) {
              if (state.pending[request]?.turnId !== turn) continue
              out.push({
                type: 'request-closed',
                request,
                how: 'turn-ended'
              })
              delete state.pending[request]
              delete state.callbackNames[request]
            }
            for (const event of completeOpenTools(
              state.sessionId,
              turn,
              state.activeTools,
              state.finishedTools,
              outcome
            )) {
              const { sessionId: _s, ...rest } = event
              out.push({
                type: 'event',
                vendorItemId: event.toolCallId,
                key: sourceKey({
                  anchor,
                  kind: 'tool.completed',
                  vendorId: event.toolCallId
                }),
                event: rest as SessionEventInput
              })
            }
          }
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'turn.completed',
              vendorId: turn
            }),
            event: {
              type: 'turn.completed',
              turnId: turn,
              outcome,
              ...(outcome === 'failed'
                ? (() => {
                    const mapped = CursorFailure.toFailure(frame['error'], {
                      sessionId: state.sessionId,
                      turnId: turn,
                      model: state.modelId,
                      ...(frame['error'] == null
                        ? { message: 'Cursor turn failed.' }
                        : {})
                    })
                    return { error: mapped.message, failure: mapped }
                  })()
                : {})
            }
          })
          out.push(...ToolSocket.endTurn(state.socket, turn))
          const openSteers = Object.keys(state.steers).length > 0
          state.turn = null
          state.run = null
          state.interruptReason = null
          if (openSteers)
            out.push({
              type: 'turn-ended',
              turnId: turn,
              settled: false
            })
          else
            out.push({
              type: 'turn-ended',
              turnId: turn,
              settled: true,
              body: {
                agentId: state.agentId,
                settings: { ...state.settings },
                tools: [...(state.nextTools ?? state.tools)],
                ...(state.nextTools === null
                  ? {}
                  : { currentTools: [...state.tools] }),
                ...(state.nextTools === null
                  ? {}
                  : { nextTools: [...state.nextTools] }),
                modelId: state.modelId,
                context: state.context,
                ...(state.host === null ? {} : { socket: state.socket })
              },
              replayFrom
            })
        } else if (frame['kind'] === 'error') {
          out.push({
            type: 'problem',
            failure: CursorFailure.refusal(
              'cursor-worker-failed',
              frame['error'],
              {
                message:
                  typeof frame['message'] === 'string'
                    ? frame['message']
                    : 'Cursor worker failed.',
                sessionId: state.sessionId
              }
            ),
            options: ['restart-agent']
          })
        }
      } catch {
        /* inbound raw already recorded */
      }
    }
    return { state, out }
  }
})
