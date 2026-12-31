import type {
  Options,
  PermissionUpdate,
  SDKAssistantMessage,
  SDKAssistantMessageError,
  SDKResultMessage,
  SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import { jsonValueSchema } from '../../events/json.js'
import { PlanId } from '../../events/plan-id.js'
import type { AskEvent } from '../../events/question-answers.js'
import type {
  AccountLimitWindow,
  AskedQuestion,
  HeldWork,
  TurnCause
} from '../../events/schema.js'
import { vendorToolsSchema } from '../../events/session-types.js'
import type { Failure, JsonValue } from '../../events/values.js'
import { captureThrownError } from '../../failure.js'
import { decodeJsonLines } from '../../keeper/json-lines.js'
import {
  type MessageAnchor,
  type RequestId,
  requestId,
  sourceKey
} from '../../keeper/record.js'
import { mergeLimitWindows } from '../../usage/limits.js'
import { estimateCostUsd } from '../../usage/prices.js'
import { Catalogue } from '../catalogue.js'
import type { FoldOutput, ProviderAgent } from '../contract.js'
import { harnessOptionsFor } from '../harness-options.js'
import { confirmPrompt } from '../prompt-confirmation.js'
import { toolIdFor } from '../tool-id.js'
import { declaredPage } from '../tool-page.js'
import { mapClaudeApproval } from './approval.js'
import { ClaudeCatalogue } from './catalogue.js'
import { claudeCommandList } from './commands.js'
import { elicitationChoices } from './elicitation.js'
import {
  assistantBlocks,
  exitCodeOf,
  helperName,
  parseToolInput,
  resultFailed,
  resultText,
  streamStart,
  toolInputOf,
  toolKindOf,
  toolResultsOf,
  toolSubjectOf
} from './events.js'
import { ClaudeFailure } from './failure.js'
import { imagesInContent } from './images.js'
import { ClaudeLimits } from './limits.js'
import { proseSnapshot, todosSnapshot } from './plans.js'
import { claudePrices } from './prices.js'
import { describeServerFinish, unseenStart } from './server-tools.js'
import type { Body, HeldTool, Settings, State } from './state.js'
import {
  bytes,
  clashingServer,
  object,
  qualifiedHostTool,
  stdio
} from './state.js'
import { clientToolBody } from './tool-body.js'
import { mcpReadId, mcpReadOutput } from './tool-ui.js'
import { ClaudeUsage } from './usage.js'
import { ClaudeVendorTools } from './vendor-tools.js'
import {
  createdScheduleWork,
  latest,
  notificationCause,
  scheduleWork,
  taskEndState,
  taskWork
} from './work.js'

/** Claude names a prompt's turn by its command, so the turn says who asked. */
const requestedCompaction = (
  state: State,
  turn: string | null
): { commandId?: string; trigger?: 'manual' } =>
  turn !== null && state.compactCommands[turn] === true
    ? { commandId: turn, trigger: 'manual' }
    : {}

/** What Claude keeps through a compaction is a tail far shorter than this. */
const trackedMessages = 256

/**
 * How many turns before the last of `turns` Claude kept messages of. It names
 * them by uuid. A message Hyper sent has its turn's id, and the others are
 * the ones `messages` places. Null: the first one kept is neither, so its
 * turn can't be told. Undefined: Claude reported keeping nothing.
 */
const keptTurns = (
  metadata: Record<string, unknown>,
  turns: readonly string[],
  messages: State['recentMessages']
): number | null | undefined => {
  const listed = object(metadata['preserved_messages'])['uuids']
  const first =
    Array.isArray(listed) && listed.length > 0
      ? listed[0]
      : object(metadata['preserved_segment'])['head_uuid']
  if (first === undefined) return undefined
  const turn = turns.includes(String(first))
    ? first
    : messages.find(([uuid]) => uuid === first)?.[1]
  const at = turns.lastIndexOf(String(turn))
  return at < 0 ? null : turns.length - 1 - at
}

const send = (
  actionId: string,
  frame: unknown,
  request?: RequestId
): FoldOutput<Body> => ({
  type: 'send',
  actionId,
  connection: stdio,
  bytes: bytes(frame),
  ...(request === undefined ? {} : { request })
})

const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0

/**
 * One AskUserQuestion entry as an asked question: its position is its id,
 * and Claude always takes a typed answer.
 */
const askedQuestion = (
  item: Record<string, unknown>,
  index: number
): AskedQuestion => ({
  id: String(index + 1),
  text: String(item['question']),
  ...(nonEmpty(item['header']) ? { header: item['header'] } : {}),
  options: (Array.isArray(item['options']) ? item['options'] : [])
    .map(object)
    .filter(option => nonEmpty(option['label']))
    .map(option => ({
      label: String(option['label']),
      ...(typeof option['description'] === 'string'
        ? { description: option['description'] }
        : {}),
      ...(typeof option['preview'] === 'string'
        ? { preview: option['preview'] }
        : {})
    })),
  multiSelect: item['multiSelect'] === true,
  allowsText: true
})

const selectionWithMode = (
  settings: Record<string, unknown>,
  mode: string
): JsonValue => {
  if (mode === 'plan' || mode === settings['interaction'])
    return settings as JsonValue
  const { permission: _permission, ...other } = settings
  const permission =
    mode === 'default'
      ? 'supervised'
      : mode === 'acceptEdits'
        ? 'accept-edits'
        : mode === 'bypassPermissions'
          ? 'full'
          : mode === 'auto'
            ? 'auto'
            : mode
  return {
    ...other,
    permission
  } as JsonValue
}

/** The consumer's `settings` as an object Hyper can write `path` into. */
const settingsObject = (
  given: unknown,
  path: string
): Record<string, unknown> => {
  if (typeof given === 'string')
    throw ClaudeFailure.thrown(
      'invalid-request',
      `Claude's settings option is a file path, so Hyper cannot write ${path} into it.`
    )
  return object(given)
}

const safeSettings = (settings: Record<string, unknown>): Settings => {
  const result: Settings = {}
  if (settings['harnessOptions'] !== undefined)
    result['harnessOptions'] = { claude: harnessOptionsFor(settings, 'claude') }
  for (const key of [
    'folder',
    'model',
    'systemPrompt',
    'pathToClaudeCodeExecutable'
  ]) {
    const value = settings[key]
    if (typeof value === 'string') result[key] = value
  }
  if (typeof settings['appendSystemPrompt'] === 'string')
    result['systemPrompt'] = settings['appendSystemPrompt']
  result['settings'] = object(settings['settings']) as JsonValue
  result['vendorTools'] = vendorToolsSchema.parse(
    settings['vendorTools'] ?? {}
  ) as JsonValue
  const ask = settings['askTools']
  if (Array.isArray(ask) && ask.every(value => typeof value === 'string'))
    result['askTools'] = ask
  const sources = settings['settingSources']
  if (
    Array.isArray(sources) &&
    sources.every(
      value => value === 'user' || value === 'project' || value === 'local'
    )
  )
    result['settingSources'] = sources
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

export const createFold = (): ProviderAgent<State, Body>['fold'] => ({
  initial(input) {
    if (input.mode === 'fork')
      throw new Error('Claude forks run in the source process.')
    const settings =
      input.mode === 'continue'
        ? input.body.settings
        : safeSettings(input.settings)
    const tools =
      input.mode === 'continue'
        ? input.body.tools
        : input.tools.tools.map(tool => ({ ...tool }))
    const resume =
      input.mode === 'resume'
        ? input.resume.vendorSessionId
        : input.mode === 'continue'
          ? (input.body.resumeTarget ?? null)
          : null
    const state: State = {
      hostServerName:
        input.mode === 'continue'
          ? (input.body.hostServerName ?? 'hyper')
          : (input.tools.name ?? 'hyper'),
      safeInitialPrompt: input.mode === 'new' ? undefined : null,
      pendingHostChanges:
        input.mode === 'continue' ? { ...input.body.pendingHostChanges } : {},
      bytes: [],
      anchor: null,
      outBytes: [],
      outAnchor: null,
      settings,
      tools,
      session: input.mode === 'continue' ? input.body.session : null,
      resume,
      resumeConfirmed:
        input.mode === 'continue'
          ? (input.body.resumeConfirmed ?? false)
          : false,
      resumeMissing:
        input.mode === 'continue' ? (input.body.resumeMissing ?? false) : false,
      turn: null,
      reportedMcp: input.mode === 'new' ? {} : { ...input.body?.reportedMcp },
      ready: input.mode === 'continue' ? (input.body.ready ?? false) : false,
      listsCommands:
        input.mode === 'continue' && input.body.listsCommands === true,
      readsMcp: input.mode === 'continue' && input.body.readsMcp === true,
      mcpTools: {},
      controlsTasks:
        input.mode === 'continue' && input.body.controlsTasks === true,
      work:
        input.mode === 'new' || input.body?.work === undefined
          ? { tasks: {}, schedules: {}, cancelled: {} }
          : (JSON.parse(JSON.stringify(input.body.work)) as State['work']),
      turnCause: false,
      workCalls: {},
      pending: {},
      requests: {},
      items: {},
      unfinishedText: {},
      attribution:
        input.mode === 'continue'
          ? { ...input.body.attribution }
          : input.mode === 'resume'
            ? { ...input.body?.attribution }
            : {},
      interrupted: false,
      lastLimit: null,
      reportedErrorResult:
        input.mode === 'continue'
          ? (input.body.reportedErrorResult ?? false)
          : false,
      limits:
        input.mode === 'continue'
          ? ([...(input.body.limits ?? [])] as AccountLimitWindow[])
          : input.mode === 'resume'
            ? ([...(input.body?.limits ?? [])] as AccountLimitWindow[])
            : [],
      compaction:
        input.mode === 'continue'
          ? (input.body.compaction ?? null)
          : input.mode === 'resume'
            ? (input.body?.compaction ?? null)
            : null,
      compactionSummary:
        input.mode === 'new' ? null : (input.body?.compactionSummary ?? null),
      compactCommands:
        input.mode === 'new' ? {} : { ...input.body?.compactCommands },
      recentTurns:
        input.mode === 'new' ? [] : [...(input.body?.recentTurns ?? [])],
      recentMessages:
        input.mode === 'new' ? [] : [...(input.body?.recentMessages ?? [])],
      blocks: {},
      blockCounts: {},
      reasoningStarted: {},
      sessionId: input.sessionId,
      toolNames:
        input.mode === 'continue'
          ? { ...input.body.toolNames }
          : input.mode === 'resume'
            ? { ...input.body?.toolNames }
            : {},
      toolAvailability:
        input.mode === 'continue' ? { ...input.body.toolAvailability } : {},
      toolIds: input.mode === 'continue' ? { ...input.body.toolIds } : {},
      activeTools: {},
      closedTools: {},
      turnMessages:
        input.mode === 'continue'
          ? { ...input.body.turnMessages }
          : input.mode === 'resume'
            ? { ...input.body?.turnMessages }
            : {},
      lastAssistant: null,
      wakeModel:
        input.mode === 'continue' ? (input.body.wakeModel ?? null) : null,
      wakePending:
        input.mode === 'continue' ? (input.body.wakePending ?? false) : false,
      vendorPrompt:
        input.mode === 'continue' ? (input.body.vendorPrompt ?? null) : null,
      vendorPromptTurn:
        input.mode === 'continue'
          ? (input.body.vendorPromptTurn ?? null)
          : null,
      lastClosedTurn:
        input.mode === 'new' ? null : (input.body?.lastClosedTurn ?? null),
      usageModel: null,
      assistantEvidence: null,
      generation: null,
      controls: input.mode === 'continue' ? { ...input.body.controls } : {},
      selectionErrors:
        input.mode === 'continue' ? { ...input.body.selectionErrors } : {},
      interruptReason: null,
      cut: null,
      ...(input.mode === 'continue' && input.activeTurnId?.startsWith('cut/')
        ? { legacyCut: input.activeTurnId }
        : {}),
      heldTools: {},
      queuedPrompts:
        input.mode === 'continue'
          ? { ...input.body.queuedPrompts }
          : input.mode === 'resume'
            ? { ...input.body?.queuedPrompts }
            : {},
      promptStarts:
        input.mode === 'continue'
          ? { ...input.body.promptStarts }
          : input.mode === 'resume'
            ? { ...input.body?.promptStarts }
            : {},
      steers:
        input.mode === 'continue'
          ? { ...input.body.steers }
          : input.mode === 'resume'
            ? { ...input.body?.steers }
            : {},
      helpers:
        input.mode === 'continue'
          ? { ...input.body.helpers }
          : input.mode === 'resume'
            ? { ...input.body?.helpers }
            : {}
    }
    const options: Record<string, JsonValue> = {
      ...harnessOptionsFor(settings, 'claude'),
      cwd: settings['folder'] ?? '',
      includePartialMessages: true,
      thinking: { type: 'adaptive', display: 'summarized' },
      forwardSubagentText: true
    }
    for (const key of ['pathToClaudeCodeExecutable']) {
      const value = settings[key]
      if (value !== undefined) options[key] = value
    }
    options['systemPrompt'] = {
      type: 'preset',
      preset: 'claude_code',
      ...(typeof settings['systemPrompt'] === 'string' &&
      settings['systemPrompt'].length > 0
        ? { append: settings['systemPrompt'] }
        : {})
    }
    if (typeof settings['model'] === 'string') {
      const selection = Catalogue.storedSelection({
        model: settings['model'],
        settings: object(settings['settings']) as Record<
          string,
          string | boolean
        >
      })
      // The consumer's `settings` object stays; Hyper's own paths go over it.
      const { settings: own, ...fields } =
        ClaudeCatalogue.startFields(selection)
      Object.assign(options, fields)
      if (own !== undefined)
        options['settings'] = {
          ...settingsObject(options['settings'], 'settings.fastMode'),
          ...own
        }
    }
    if (Array.isArray(settings['askTools'])) {
      const given = settingsObject(
        options['settings'],
        'settings.permissions.ask'
      )
      options['settings'] = {
        ...given,
        permissions: {
          ...object(given['permissions']),
          ask: settings['askTools']
        }
      } as JsonValue
    }
    // An internal setting, given only by the standard suite. It goes over a
    // consumer's `settingSources`.
    if (Array.isArray(settings['settingSources']))
      options['settingSources'] = settings['settingSources']
    const vendorTools = vendorToolsSchema.parse(settings['vendorTools'] ?? {})
    const { disallowedTools } = ClaudeVendorTools.forSession(vendorTools)
    if (disallowedTools.length > 0) options['disallowedTools'] = disallowedTools
    // A host tool the consumer declares 'allow' runs without asking, by
    // Claude's own allow rule for it; Claude's deny and ask rules still go
    // first. Any other host tool follows Claude's permissions. A configured
    // server Claude names the same as the host server is the consumer's,
    // and gets no rule from Hyper.
    const allowed = input.tools.tools
      .filter(tool => tool.permission === 'allow')
      .map(tool => qualifiedHostTool(state.hostServerName, tool.name))
    if (
      allowed.length > 0 &&
      clashingServer(object(settings['mcpServers']), state.hostServerName) ===
        undefined
    ) {
      const given = options['allowedTools']
      options['allowedTools'] = [
        ...(Array.isArray(given) ? given : []),
        ...allowed
      ]
    }
    if (resume !== null) options['resume'] = resume
    return {
      state,
      out:
        input.mode === 'continue'
          ? Object.entries(state.steers)
              .filter(
                ([, steer]) =>
                  steer.accepted && (!steer.started || state.turn !== null)
              )
              .map(([commandId, steer]) => ({
                type: 'steer-queued' as const,
                commandId,
                ...(steer.stopIds === undefined
                  ? {}
                  : { stopIds: steer.stopIds }),
                ...(steer.started && state.turn !== null
                  ? { turnId: state.turn }
                  : {})
              }))
          : [
              send('start', {
                kind: 'start',
                options,
                // Hooks attribute tools, report compaction and show the prompt
                // of a turn Claude starts by itself, without changing any.
                hooks: {
                  PreToolUse: [{}],
                  PostCompact: [{}],
                  UserPromptSubmit: [{}],
                  Stop: [{}]
                },
                ...(state.hostServerName === 'hyper'
                  ? {}
                  : { hostServerName: state.hostServerName }),
                mcpServers: settings['mcpServers'],
                ...((input.tools.name !== undefined || tools.length) &&
                (tools.length > 0 ||
                  clashingServer(
                    object(settings['mcpServers']),
                    state.hostServerName
                  ) === undefined)
                  ? {
                      host: {
                        name: state.hostServerName,
                        tools: tools.map(
                          ({ name, description, inputSchema }) => ({
                            name,
                            description,
                            inputSchema
                          })
                        )
                      }
                    }
                  : {})
              }),
              ...(resume === null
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
    const out: FoldOutput<Body>[] = []
    /** The newest turns begun, the ones this record begins included. */
    const turnsBegun = () =>
      [
        ...state.recentTurns,
        ...out.flatMap(item =>
          item.type === 'event' &&
          item.event.type === 'turn.started' &&
          typeof item.event['turnId'] === 'string'
            ? [item.event['turnId']]
            : []
        )
      ].slice(-8)
    const blockKey = (helper: string | null, id: string) =>
      JSON.stringify([helper, id])
    const newItem = (
      helper: string | null,
      id: string,
      index: number,
      type: string
    ) => {
      const key = JSON.stringify([helper, id, index, type])
      const ordinal = state.blockCounts[key] ?? 0
      state.blockCounts[key] = ordinal + 1
      return `${helper === null ? '' : `${helper}:`}${id}:${index}:${type}:${ordinal}`
    }
    const refuseHeld = (held: HeldTool) => {
      delete state.heldTools[held.callbackId]
      out.push({
        type: 'request-closed',
        request: held.request,
        how: 'turn-ended'
      })
    }
    const dispatchHeld = (held: HeldTool): boolean => {
      const started = state.toolNames[held.callId]
      if (held.hasCorrelation && started === undefined) return false
      const helper = state.attribution[held.callId] ?? null
      const requestTurn =
        helper !== null && state.helpers[helper]?.background === true
          ? null
          : held.turnId
      delete state.heldTools[held.callbackId]
      state.pending[held.request] = {
        id: held.callbackId,
        name: 'host-tool',
        turnId: requestTurn
      }
      out.push({
        type: 'request-opened',
        request: held.request,
        what: {
          kind: 'tool-call',
          origin: { turnId: requestTurn, helperId: helper, caller: null },
          callId: held.callId,
          tool: held.tool,
          ...(held.toolId === undefined ? {} : { toolId: held.toolId }),
          ...((held.available ??
          state.tools.some(tool => tool.name === held.tool))
            ? {}
            : { available: false }),
          schemaVersion:
            state.tools.find(tool => tool.name === held.tool)?.schemaVersion ??
            1,
          input: held.input
        }
      })
      return true
    }
    if (entry.kind === 'note') {
      try {
        const note = object(
          JSON.parse(Buffer.from(entry.bytes).toString('utf8'))
        )
        const nested = object(note['note'])
        if (
          note['type'] === 'command-note' &&
          typeof note['commandId'] === 'string' &&
          nested['type'] === 'host-tools-target'
        )
          state.pendingHostChanges[note['commandId']] = nested[
            'tools'
          ] as State['pendingHostChanges'][string]
        if (
          note['type'] === 'command-note' &&
          typeof note['commandId'] === 'string' &&
          nested['type'] === 'compact-requested'
        )
          state.compactCommands[note['commandId']] = true
        if (note['type'] === 'interrupt-intent' && note['reason'] === 'stop') {
          // The reason belongs to the turn it stops. With no turn open (a
          // stop refused because the turn had just ended) it would be read
          // by the next turn, whose failures would show as stopped.
          if (state.turn !== null) state.interruptReason = 'stop'
          for (const [commandId, steer] of Object.entries(state.steers)) {
            steer.stopped = true
            if (typeof note['commandId'] === 'string') {
              steer.stopIds = [
                ...new Set([...(steer.stopIds ?? []), note['commandId']])
              ]
              if (steer.accepted)
                out.push({
                  type: 'steer-queued',
                  commandId,
                  stopIds: steer.stopIds,
                  ...(steer.started && state.turn !== null
                    ? { turnId: state.turn }
                    : {})
                })
            }
          }
        }
      } catch {
        /* Ignore unrelated notes. */
      }
      return { state, out }
    }
    if (entry.kind === 'exit' && state.turn !== null) {
      const anchor = context.anchorAt(0)
      for (const [item, pending] of Object.entries(state.unfinishedText)) {
        if (
          pending.helper !== null &&
          state.helpers[pending.helper]?.background === true
        )
          continue
        out.push({
          type: 'final',
          vendorItemId: item,
          key: sourceKey({ anchor, kind: 'final', vendorId: item }),
          event: {
            type: 'text.completed',
            turnId: state.turn,
            itemId: item,
            text: pending.text,
            ...(pending.helper === null ? {} : { helperId: pending.helper })
          }
        })
        delete state.unfinishedText[item]
      }
      return { state, out }
    }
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
    for (const { anchor, value, replayFrom } of messages) {
      if (!isOut) {
        const frame = object(value)
        const sdkMessage =
          frame['kind'] === 'message' ? object(frame['message']) : {}
        const type = sdkMessage['type']
        const subtype = sdkMessage['subtype']
        const label =
          typeof type === 'string' && type.length > 0
            ? type === 'system' && typeof subtype === 'string'
              ? `system/${subtype}`
              : type
            : undefined
        out.push({
          type: 'raw',
          key: sourceKey({ anchor, kind: 'raw' }),
          frame: value as JsonValue,
          ...(label === undefined ? {} : { label })
        })
      }
      const unreadable = () => {
        if (isOut) return
        const message = 'Claude sent a message Hyper could not read.'
        out.push({
          type: 'event',
          key: sourceKey({ anchor, kind: 'unreadable' }),
          event: {
            type: 'error',
            ...(state.turn === null ? {} : { turnId: state.turn }),
            message,
            retrying: false,
            failure: {
              kind: 'other',
              message,
              provider: 'claude',
              raw: value as JsonValue
            }
          }
        })
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        unreadable()
        continue
      }
      const closeTurnItems = (turn: string, outcome: string, all = false) => {
        for (const [item, pending] of Object.entries(state.unfinishedText)) {
          if (
            !all &&
            pending.helper !== null &&
            state.helpers[pending.helper]?.background === true
          )
            continue
          out.push({
            type: 'final',
            vendorItemId: item,
            key: sourceKey({ anchor, kind: 'final', vendorId: item }),
            event: {
              type: 'text.completed',
              turnId: turn,
              itemId: item,
              text: pending.text,
              ...(pending.helper === null ? {} : { helperId: pending.helper })
            }
          })
          delete state.unfinishedText[item]
        }
        for (const [id, tool] of Object.entries(state.activeTools)) {
          if (
            !all &&
            tool.helper !== null &&
            state.helpers[tool.helper]?.background === true
          )
            continue
          out.push({
            type: 'event',
            key: sourceKey({
              anchor,
              kind: 'tool.completed',
              vendorId: id
            }),
            event: {
              type: 'tool.completed',
              turnId: turn,
              toolCallId: id,
              output: '',
              status:
                outcome === 'stopped' || outcome === 'interrupted'
                  ? 'stopped'
                  : 'failed',
              ...(tool.helper === null ? {} : { helperId: tool.helper })
            }
          })
          delete state.activeTools[id]
        }
      }
      const workEvent = (
        at: MessageAnchor,
        event:
          | { type: 'work.changed'; work: HeldWork }
          | {
              type: 'work.ended'
              workId: string
              state: 'done' | 'failed' | 'cancelled'
              raw: JsonValue
            }
      ) =>
        out.push({
          type: 'event',
          key: sourceKey({
            anchor: at,
            kind: event.type,
            vendorId:
              event.type === 'work.changed' ? event.work.workId : event.workId
          }),
          event
        })
      // Claude's own list of crons and wakeups replaces Hyper's picture: a new
      // or changed entry is reported, and one no longer listed has ended,
      // cancelled when a cancel for it was seen, otherwise done.
      const syncSchedules = (list: unknown[], at: MessageAnchor) => {
        const listed = new Set<string>()
        for (const entry of list) {
          const work = scheduleWork(object(entry))
          if (work === undefined) continue
          listed.add(work.workId)
          const before = state.work.schedules[work.workId] as
            | Record<string, unknown>
            | undefined
          const merged = {
            ...(typeof before?.['toolCallId'] === 'string'
              ? { toolCallId: before['toolCallId'] }
              : {}),
            ...(typeof before?.['createdInTurn'] === 'string'
              ? { createdInTurn: before['createdInTurn'] }
              : {}),
            ...(typeof before?.['title'] === 'string'
              ? { title: before['title'] }
              : {}),
            ...work
          } as HeldWork
          if (JSON.stringify(before) === JSON.stringify(merged)) continue
          state.work.schedules[work.workId] = merged as JsonValue
          workEvent(at, { type: 'work.changed', work: merged })
        }
        for (const workId of Object.keys(state.work.schedules)) {
          if (listed.has(workId)) continue
          delete state.work.schedules[workId]
          workEvent(at, {
            type: 'work.ended',
            workId,
            state: state.work.cancelled[workId] ? 'cancelled' : 'done',
            raw: { session_crons: list as JsonValue[] }
          })
          delete state.work.cancelled[workId]
        }
      }
      const endTask = (
        taskId: string,
        endState: 'done' | 'failed' | 'cancelled',
        raw: JsonValue,
        at: MessageAnchor
      ) => {
        if (state.work.tasks[taskId]?.reported)
          workEvent(at, {
            type: 'work.ended',
            workId: taskId,
            state: endState,
            raw
          })
        delete state.work.tasks[taskId]
        state.work.ended = latest({ ...state.work.ended, [taskId]: true })
      }
      const reportTask = (taskId: string, at: MessageAnchor) => {
        const task = state.work.tasks[taskId]
        if (task === undefined || task.reported) return
        task.reported = true
        workEvent(at, { type: 'work.changed', work: task.work as HeldWork })
      }
      // How a turn ends, with or without its result: close what is open,
      // say how it ended, and forget the turn's state.
      const endTurn = (
        turn: string,
        outcome: 'completed' | 'stopped' | 'interrupted' | 'failed',
        turnFailure?: ReturnType<typeof ClaudeFailure.result>,
        cause?: TurnCause
      ) => {
        for (const held of Object.values(state.heldTools))
          if (held.turnId === turn) refuseHeld(held)
        for (const request of Object.keys(state.pending) as RequestId[]) {
          if (state.pending[request]?.turnId !== turn) continue
          out.push({
            type: 'request-closed',
            request,
            how: 'turn-ended'
          })
          delete state.pending[request]
        }
        closeTurnItems(turn, outcome)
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
            ...(turnFailure === undefined
              ? {}
              : {
                  error: turnFailure.message,
                  failure: turnFailure
                }),
            ...(cause === undefined ? {} : { cause })
          }
        })
        state.turnCause = false
        state.workCalls = {}
        state.lastClosedTurn = turn
        state.turn = null
        state.vendorPromptTurn = null
        if (state.cut !== null) delete state.steers[state.cut]
        state.cut = null
        state.interruptReason = null
        state.interrupted = false
        if (state.lastAssistant !== null)
          state.turnMessages[turn] = state.lastAssistant
        state.lastAssistant = null
        state.usageModel = null
        state.closedTools = {}
        state.assistantEvidence = null
        state.generation = null
        const backgroundPending =
          Object.values(state.helpers).some(
            helper => helper.background === true
          ) ||
          Object.values(state.pending).some(item => item.turnId === null) ||
          Object.values(state.heldTools).some(item => item.turnId === null)
        if (backgroundPending)
          out.push({ type: 'turn-ended', turnId: turn, settled: false })
        else
          out.push({
            type: 'turn-ended',
            turnId: turn,
            settled: true,
            body: {
              session: state.session,
              ...(state.hostServerName === 'hyper'
                ? {}
                : { hostServerName: state.hostServerName }),
              settings: { ...state.settings },
              controls: { ...state.controls },
              pendingHostChanges: { ...state.pendingHostChanges },
              selectionErrors: { ...state.selectionErrors },
              tools: [...state.tools],
              turnMessages: { ...state.turnMessages },
              steers: Object.fromEntries(
                Object.entries(state.steers).map(([id, steer]) => [
                  id,
                  { ...steer }
                ])
              ),
              helpers: { ...state.helpers },
              toolNames: { ...state.toolNames },
              toolAvailability: { ...state.toolAvailability },
              ...(Object.keys(state.toolIds).length === 0
                ? {}
                : { toolIds: { ...state.toolIds } }),
              attribution: { ...state.attribution },
              queuedPrompts: { ...state.queuedPrompts },
              promptStarts: { ...state.promptStarts },
              lastClosedTurn: state.lastClosedTurn,
              wakePending: state.wakePending,
              wakeModel: state.wakeModel,
              ...(state.vendorPrompt === null
                ? {}
                : { vendorPrompt: state.vendorPrompt }),
              ...(state.vendorPromptTurn === null
                ? {}
                : { vendorPromptTurn: state.vendorPromptTurn }),
              ready: state.ready,
              ...(state.listsCommands ? { listsCommands: true as const } : {}),
              ...(state.readsMcp ? { readsMcp: true as const } : {}),
              ...(state.controlsTasks ? { controlsTasks: true as const } : {}),
              work: JSON.parse(JSON.stringify(state.work)) as State['work'],
              resumeTarget: state.resume,
              resumeConfirmed: state.resumeConfirmed,
              resumeMissing: state.resumeMissing,
              compaction: state.compaction,
              compactionSummary: state.compactionSummary,
              compactCommands: { ...state.compactCommands },
              recentTurns: turnsBegun(),
              recentMessages: [...state.recentMessages],
              reportedErrorResult: state.reportedErrorResult,
              reportedMcp: { ...state.reportedMcp },
              limits: JSON.parse(JSON.stringify(state.limits)) as JsonValue[]
            },
            replayFrom
          })
      }
      try {
        const frame = object(value)
        if (!isOut && frame['kind'] === 'message') {
          const body = frame['message']
          if (
            body === null ||
            typeof body !== 'object' ||
            Array.isArray(body) ||
            typeof object(body)['type'] !== 'string' ||
            object(body)['type'] === ''
          ) {
            unreadable()
            continue
          }
        }
        if (isOut) {
          if (frame['kind'] === 'start') {
            const name =
              object(frame['host'])['name'] ?? frame['hostServerName']
            state.hostServerName = typeof name === 'string' ? name : 'hyper'
          }
          if (
            frame['kind'] === 'start' &&
            typeof object(frame['options'])['resume'] === 'string'
          ) {
            state.resume = object(frame['options'])['resume'] as string
            state.resumeConfirmed = false
            state.resumeMissing = false
          }
          if (
            frame['kind'] === 'input' &&
            (frame['route'] === 'prompt' ||
              (frame['route'] === undefined && state.turn === null))
          ) {
            const id = object(frame['message'])['uuid']
            if (typeof id === 'string') {
              state.promptStarts[id] = false
              if (state.safeInitialPrompt === undefined)
                state.safeInitialPrompt = id
            }
          }
          if (frame['kind'] === 'input' && state.turn !== null) {
            const id = object(frame['message'])['uuid']
            if (typeof id === 'string') {
              if (frame['route'] === 'prompt') state.queuedPrompts[id] = true
              else state.steers[id] ??= { accepted: false }
            }
          }
          if (
            frame['kind'] === 'control' &&
            typeof frame['id'] === 'string' &&
            typeof frame['method'] === 'string' &&
            frame['value'] !== undefined
          )
            state.controls[frame['id']] = {
              method: frame['method'],
              value: frame['value'] as JsonValue,
              ...(frame['selection'] === undefined
                ? {}
                : { selection: frame['selection'] as JsonValue })
            }
          if (
            frame['kind'] === 'callback-result' &&
            typeof frame['id'] === 'string'
          ) {
            const request = state.requests[frame['id']]
            const pending =
              request === undefined ? undefined : state.pending[request]
            if (pending?.name === 'question') pending.answered = true
          }
          if (frame['kind'] === 'input' && state.turn === null) {
            const turn = String(object(frame['message'])['uuid'] ?? '')
            if (turn !== '') {
              state.turn = turn
              state.vendorPrompt = null
              state.lastLimit = null
              state.interrupted = false
              out.push(
                { type: 'turn-started', turnId: turn, commandId: turn },
                {
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'turn.started',
                    vendorId: turn
                  }),
                  event: { type: 'turn.started', turnId: turn }
                }
              )
              // A goal call's `/goal …` is taken once its turn starts.
              // Claude Code reports no goal state, so the answer has none.
              // (A consumer's own `/goal` message gets the same answer,
              // which nobody waits for.)
              const content = object(object(frame['message'])['message'])[
                'content'
              ]
              if (typeof content === 'string' && /^\/goal(\s|$)/.test(content))
                out.push({
                  type: 'goal-result',
                  commandId: turn,
                  result: { goal: null, turnId: turn }
                })
            }
          } else if (
            frame['kind'] === 'control' &&
            frame['method'] === 'interrupt'
          )
            state.interrupted = true
          continue
        }
        if (
          frame['kind'] === 'host-tools-result' &&
          typeof frame['id'] === 'string' &&
          state.pendingHostChanges[frame['id']] !== undefined
        ) {
          const commandId = frame['id']
          const tools = state.pendingHostChanges[commandId]
          if (
            tools !== undefined &&
            (frame['status'] === 'applied' || frame['status'] === 'failed')
          ) {
            if (frame['status'] === 'applied')
              state.tools = tools.tools.map(tool => ({ ...tool }))
            out.push({
              type: 'host-tools-result',
              commandId,
              tools,
              result:
                frame['status'] === 'applied'
                  ? { kind: 'applied' }
                  : {
                      kind: 'failed',
                      failure: {
                        code: 'host-tools-failed',
                        message:
                          typeof frame['message'] === 'string'
                            ? frame['message']
                            : 'Claude did not apply the host tools.'
                      }
                    }
            })
            delete state.pendingHostChanges[commandId]
          }
        } else if (frame['kind'] === 'post-compact') {
          const hook = object(frame['value'])
          const helper =
            typeof hook['agent_id'] === 'string' && hook['agent_id'].length > 0
              ? hook['agent_id']
              : null
          const turn =
            helper === null || state.helpers[helper]?.background === false
              ? state.turn
              : null
          // The summary goes on the attempt's `compaction.finished`. A helper's,
          // or one with no attempt open, has no such event and stays a notice.
          if (
            hook['hook_event_name'] === 'PostCompact' &&
            typeof hook['compact_summary'] === 'string' &&
            hook['compact_summary'].length > 0 &&
            helper === null &&
            state.compaction !== null
          )
            state.compactionSummary = hook['compact_summary']
          else if (
            hook['hook_event_name'] === 'PostCompact' &&
            typeof hook['compact_summary'] === 'string' &&
            hook['compact_summary'].length > 0
          )
            out.push({
              type: 'event',
              key: sourceKey({ anchor, kind: 'notice' }),
              event: {
                type: 'notice',
                kind: 'conversation-summary',
                message: hook['compact_summary'],
                ...(turn === null ? {} : { turnId: turn }),
                ...(helper === null ? {} : { helperId: helper })
              }
            })
        } else if (frame['kind'] === 'prompt-submit') {
          // Claude reports a prompt it starts by itself (a scheduled prompt,
          // a wakeup, a background task's notice) only here, never on its
          // stream. Our own prompts open their turn before Claude runs them,
          // so a prompt seen with no turn open is held for the turn Claude
          // opens next.
          const hook = object(frame['value'])
          if (
            hook['hook_event_name'] === 'UserPromptSubmit' &&
            typeof hook['prompt'] === 'string' &&
            hook['agent_id'] === undefined
          ) {
            if (state.turn === null) state.vendorPrompt = hook['prompt']
            else if (state.turn === state.vendorPromptTurn) {
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'message.user',
                  vendorId: state.turn
                }),
                event: {
                  type: 'message.user',
                  turnId: state.turn,
                  text: hook['prompt'],
                  steer: false,
                  sentBy: { kind: 'vendor' }
                }
              })
              state.vendorPromptTurn = null
            }
          }
        } else if (frame['kind'] === 'process-exit') {
          // The Claude process ended. Its background sub-agents and workflows
          // run inside it, so they ended with it; Claude can't report that.
          // Its shells and monitors are processes of their own: after a clean
          // exit Claude reports them stopped, after a hard kill they run on.
          for (const [taskId, task] of Object.entries(state.work.tasks)) {
            const taskType = object(object(task.work)['raw'])['task_type']
            if (taskType === 'local_agent' || taskType === 'local_workflow')
              endTask(taskId, 'failed', frame as JsonValue, anchor)
          }
        } else if (frame['kind'] === 'stop-hook') {
          // Claude's own list of the session's crons and wakeups, given at
          // each turn's end only to a Stop hook.
          const hook = object(frame['value'])
          if (
            hook['hook_event_name'] === 'Stop' &&
            Array.isArray(hook['session_crons'])
          )
            syncSchedules(hook['session_crons'], anchor)
        } else if (frame['kind'] === 'started') {
          state.ready = true
          state.listsCommands =
            Array.isArray(frame['reads']) &&
            frame['reads'].includes('supportedCommands')
          state.readsMcp =
            Array.isArray(frame['reads']) && frame['reads'].includes('mcpCall')
          state.controlsTasks =
            Array.isArray(frame['reads']) && frame['reads'].includes('stopTask')
        } else if (frame['kind'] === 'mcp-tool') {
          // The MCP tool behind a call, looked up before its result.
          if (
            typeof frame['toolUseId'] === 'string' &&
            typeof frame['server'] === 'string' &&
            typeof frame['tool'] === 'string'
          )
            state.mcpTools[frame['toolUseId']] = {
              server: frame['server'],
              tool: frame['tool'],
              ...(frame['meta'] === undefined
                ? {}
                : { meta: frame['meta'] as JsonValue })
            }
        } else if (
          (frame['kind'] === 'control-result' ||
            frame['kind'] === 'control-error') &&
          typeof frame['id'] === 'string' &&
          mcpReadId(frame['id']) !== null
        ) {
          out.push(mcpReadOutput(frame, state.sessionId))
        } else if (
          (frame['kind'] === 'control-result' ||
            frame['kind'] === 'control-error') &&
          typeof frame['id'] === 'string' &&
          frame['id'].startsWith('work/')
        ) {
          // The answer to a `work` command: Claude's own stop_task or
          // get_task_output reply, as given.
          // work/<commandId>/<op>: the command id may itself hold slashes.
          const cut = frame['id'].lastIndexOf('/')
          const commandId = frame['id'].slice('work/'.length, cut)
          const op = frame['id'].slice(cut + 1)
          const answer = object(frame['result'])
          delete state.controls[frame['id']]
          out.push({
            type: 'work-result',
            commandId,
            result:
              frame['kind'] === 'control-error'
                ? {
                    refused: ClaudeFailure.refusal('claude-work-failed', frame)
                  }
                : op === 'read-output'
                  ? {
                      op: 'read-output',
                      output: {
                        output:
                          typeof answer['output'] === 'string'
                            ? answer['output']
                            : '',
                        ...(typeof answer['total_bytes'] === 'number'
                          ? { totalBytes: answer['total_bytes'] }
                          : {}),
                        ...(typeof answer['truncated'] === 'boolean'
                          ? { truncated: answer['truncated'] }
                          : {})
                      }
                    }
                  : {
                      op: 'cancel',
                      raw: (frame['result'] ?? null) as JsonValue
                    }
          })
        } else if (
          (frame['kind'] === 'control-result' ||
            frame['kind'] === 'control-error') &&
          typeof frame['id'] === 'string' &&
          frame['id'].startsWith('commands/')
        ) {
          // The answer to a `list-commands` read: the live query's own list.
          out.push({
            type: 'commands-result',
            commandId: frame['id'].slice('commands/'.length),
            result:
              frame['kind'] === 'control-result'
                ? claudeCommandList((frame['result'] ?? null) as JsonValue)
                : {
                    refused: ClaudeFailure.refusal(
                      'claude-commands-failed',
                      frame
                    )
                  }
          })
        } else if (
          (frame['kind'] === 'control-result' ||
            frame['kind'] === 'control-error') &&
          typeof frame['id'] === 'string' &&
          state.controls[frame['id']] !== undefined
        ) {
          const control = state.controls[frame['id']]
          if (frame['kind'] === 'control-result' && control !== undefined) {
            if (
              control.method === 'setModel' &&
              typeof control.value === 'string'
            )
              state.settings['model'] = (object(control.selection)['model'] ??
                control.value) as JsonValue
            if (control.method === 'setPermissionMode') {
              const mode = object(frame['result'])['mode']
              if (typeof mode === 'string') {
                state.settings['permissionMode'] = mode
                state.settings['settings'] = selectionWithMode(
                  object(state.settings['settings']),
                  mode
                )
              }
            }
            if (
              control.method === 'applyFlagSettings' &&
              control.selection !== undefined
            ) {
              const selection = object(control.selection)
              const mode = state.settings['permissionMode']
              const { permission: _requested, ...otherSettings } = object(
                selection['settings']
              )
              state.settings['settings'] =
                typeof mode === 'string'
                  ? selectionWithMode(object(selection['settings']), mode)
                  : ({
                      ...otherSettings,
                      ...('permission' in object(state.settings['settings'])
                        ? {
                            permission: object(state.settings['settings'])[
                              'permission'
                            ]
                          }
                        : {})
                    } as JsonValue)
            }
          }
          const isSettings =
            control !== undefined &&
            ['setModel', 'setPermissionMode', 'applyFlagSettings'].includes(
              control.method
            )
          if (isSettings) {
            const commandId = frame['id'].slice(frame['id'].indexOf('/') + 1)
            if (frame['kind'] === 'control-error')
              state.selectionErrors[commandId] ??= (frame['error'] ??
                frame['message'] ??
                null) as JsonValue
            if (control.method === 'applyFlagSettings') {
              const error = state.selectionErrors[commandId]
              delete state.selectionErrors[commandId]
              const reported = {
                model: state.settings['model'],
                settings: state.settings['settings'] ?? {}
              }
              if (error !== undefined)
                out.push({
                  type: 'settings-result',
                  result: { kind: 'applied', reported }
                })
              out.push({
                type: 'settings-result',
                commandId,
                result:
                  error === undefined
                    ? { kind: 'applied', reported }
                    : {
                        kind: 'refused',
                        error,
                        failure: ClaudeFailure.refusal(
                          'claude-control-failed',
                          error,
                          {
                            sessionId: state.sessionId,
                            ...state.lastLimit
                          }
                        )
                      }
              })
            }
          }
          if (frame['kind'] === 'control-error' && !isSettings)
            out.push({
              type: 'problem',
              failure: ClaudeFailure.refusal(
                'claude-control-failed',
                frame['error'],
                {
                  message:
                    typeof frame['message'] === 'string'
                      ? frame['message']
                      : 'Claude refused the control request.',
                  sessionId: state.sessionId,
                  ...state.lastLimit
                }
              ),
              options: ['restart-agent']
            })
          delete state.controls[frame['id']]
        } else if (
          frame['kind'] === 'fork-result' &&
          typeof frame['id'] === 'string' &&
          typeof frame['sessionId'] === 'string'
        ) {
          out.push({
            type: 'fork-result',
            commandId: frame['id'],
            result:
              frame['sessionId'] === state.session
                ? {
                    refused: {
                      code: 'fork-failed',
                      message: 'Claude returned the parent session ID.'
                    }
                  }
                : { resume: { vendorSessionId: frame['sessionId'] } }
          })
        } else if (
          frame['kind'] === 'fork-error' &&
          typeof frame['id'] === 'string'
        ) {
          out.push({
            type: 'fork-result',
            commandId: frame['id'],
            result: {
              refused: ClaudeFailure.refusal('fork-failed', frame['error'], {
                message:
                  typeof frame['message'] === 'string'
                    ? frame['message']
                    : 'Claude did not create a fork.',
                sessionId: state.sessionId,
                ...state.lastLimit
              })
            }
          })
        } else if (
          (frame['kind'] === 'error' || frame['kind'] === 'process-error') &&
          typeof frame['message'] === 'string'
        ) {
          const details = object(frame['error'])
          if (
            state.reportedErrorResult &&
            details['errorClass'] === 'error_result'
          ) {
            state.reportedErrorResult = false
            continue
          }
          const turn = state.turn
          const missingExecutable =
            details['code'] === 'ENOENT' ||
            object(details['cause'])['code'] === 'ENOENT'
          const failure = ClaudeFailure.refusal(
            'claude-worker-failed',
            frame['error'],
            {
              message: frame['message'],
              sessionId: state.sessionId,
              ...(turn === null ? {} : { turnId: turn }),
              ...state.lastLimit,
              ...(frame['kind'] === 'process-error'
                ? {
                    kind: missingExecutable
                      ? ('not-installed' as const)
                      : ('provider-unavailable' as const)
                  }
                : {})
            }
          )
          if (turn === null) {
            out.push({
              type: 'problem',
              failure,
              options: ['restart-agent']
            })
          } else {
            for (const held of Object.values(state.heldTools))
              if (held.turnId === turn) refuseHeld(held)
            for (const request of Object.keys(state.pending) as RequestId[])
              if (state.pending[request]?.turnId === turn) {
                out.push({
                  type: 'request-closed',
                  request,
                  how: 'turn-ended'
                })
                delete state.pending[request]
              }
            closeTurnItems(turn, 'failed', true)
            for (const helperId of Object.keys(state.helpers)) {
              delete state.helpers[helperId]
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'helper.completed',
                  vendorId: helperId
                }),
                event: {
                  type: 'helper.completed',
                  helperId,
                  turnId: turn,
                  outcome: 'stopped'
                }
              })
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
                outcome: 'failed',
                error: failure.message,
                failure
              }
            })
            out.push({ type: 'turn-ended', turnId: turn, settled: false })
            state.lastClosedTurn = turn
            state.turn = null
            state.vendorPromptTurn = null
          }
        } else if (
          frame['kind'] === 'process-start' &&
          typeof frame['id'] === 'string'
        ) {
          out.push(
            send(`process/${frame['id']}`, {
              kind: 'process-recorded',
              id: frame['id'],
              accepted: true
            })
          )
        } else if (
          frame['kind'] === 'callback' &&
          typeof frame['id'] === 'string'
        ) {
          const id = frame['id'] as string
          const request = requestId({
            incarnation: context.incarnation,
            connection: stdio,
            vendorRequestId: id,
            firstSeen: anchor
          })
          const name = String(frame['name'])
          const input = object(frame['input'])
          state.requests[id] = request
          const callbackTurn = state.turn
          const origin = {
            turnId: callbackTurn,
            helperId: null,
            caller: null
          }
          if (name === 'hook') {
            const hook = object(input['value'])
            const tool = hook['tool_use_id'] ?? input['toolUseID']
            if (
              typeof tool === 'string' &&
              state.attribution[tool] === undefined
            )
              state.attribution[tool] =
                typeof hook['agent_id'] === 'string' ? hook['agent_id'] : null
            out.push(
              send(
                `hook/${id}`,
                { kind: 'callback-result', id, name, result: {} },
                request
              )
            )
          } else if (name === 'permission') {
            const toolInput = object(input['toolInput'])
            const options = object(input['options'])
            const tool = String(input['toolName'] ?? '')
            const helper =
              state.attribution[String(options['toolUseID'])] ?? null
            const requestTurn =
              helper !== null && state.helpers[helper]?.background === true
                ? null
                : callbackTurn
            if (
              tool === 'AskUserQuestion' &&
              requestTurn !== null &&
              Array.isArray(toolInput['questions']) &&
              toolInput['questions'].some(
                item =>
                  typeof object(item)['question'] === 'string' &&
                  String(object(item)['question']).length > 0
              )
            ) {
              const rawQuestions = Array.isArray(toolInput['questions'])
                ? toolInput['questions']
                : []
              // Ids are positions in Claude's own list; a question with no
              // text is skipped but keeps the others' positions.
              const items = rawQuestions.map(object)
              const texts = items.map(item =>
                typeof item['question'] === 'string' ? item['question'] : ''
              )
              const [first, ...rest] = items.flatMap((item, index) =>
                texts[index] === '' ? [] : [askedQuestion(item, index)]
              )
              if (first === undefined) continue
              const question: AskEvent = {
                type: 'question',
                questionId: request,
                ...(state.turn === null ? {} : { turnId: state.turn }),
                questions: [first, ...rest],
                request: input as JsonValue
              }
              state.pending[request] = {
                id,
                name: 'question',
                toolInput,
                questions: texts,
                turnId: state.turn
              }
              out.push({
                type: 'event',
                key: sourceKey({ anchor, kind: 'question', vendorId: id }),
                event: question
              })
              out.push({
                type: 'request-opened',
                request,
                what: { kind: 'question', origin, question }
              })
              continue
            }
            const approval = mapClaudeApproval({
              requestId: request,
              turnId: requestTurn,
              helperId: helper,
              tool,
              toolInput,
              options: options as Parameters<
                NonNullable<Options['canUseTool']>
              >[2]
            })
            state.pending[request] = {
              id,
              name,
              toolInput,
              toolUseID: String(options['toolUseID'] ?? ''),
              suggestions: (options['suggestions'] ?? []) as PermissionUpdate[],
              turnId: requestTurn
            }
            out.push({
              type: 'request-opened',
              request,
              what: {
                kind: 'approval',
                origin: { ...origin, turnId: requestTurn, helperId: helper },
                subject: approval as JsonValue
              }
            })
          } else if (name === 'elicitation') {
            const title = object(input['request'])['message']
            state.pending[request] = { id, name, turnId: state.turn }
            out.push({
              type: 'request-opened',
              request,
              what: {
                kind: 'approval',
                origin,
                subject: {
                  type: 'approval.requested',
                  approvalId: request,
                  ...(state.turn === null ? {} : { turnId: state.turn }),
                  subject: {
                    kind: 'other',
                    title:
                      typeof title === 'string' && title.length
                        ? title
                        : 'MCP elicitation'
                  },
                  request: input as JsonValue,
                  choices: elicitationChoices(object(input['request']))
                } as JsonValue
              }
            })
          } else if (name === 'host-tool') {
            const meta = object(input['_meta'])
            const toolUseID = meta['claudecode/toolUseId']
            const tool = String(input['name'] ?? '')
            const hasCorrelation =
              typeof toolUseID === 'string' && toolUseID.length > 0
            const held: HeldTool = {
              callbackId: id,
              request,
              tool,
              callId: hasCorrelation ? toolUseID : id,
              hasCorrelation,
              ...(() => {
                const selected =
                  (hasCorrelation ? state.toolIds[toolUseID] : undefined) ??
                  toolIdFor(state.tools, tool)
                return selected === undefined ? {} : { toolId: selected }
              })(),
              available:
                (hasCorrelation
                  ? state.toolAvailability[toolUseID]
                  : undefined) ?? state.tools.some(item => item.name === tool),
              input: (input['arguments'] ?? {}) as JsonValue,
              turnId: callbackTurn
            }
            state.heldTools[id] = held
            dispatchHeld(held)
          } else {
            state.pending[request] = { id, name, turnId: state.turn }
            out.push({
              type: 'request-opened',
              request,
              what: {
                kind: 'approval',
                origin,
                subject: {
                  type: 'approval.requested',
                  approvalId: request,
                  ...(state.turn === null ? {} : { turnId: state.turn }),
                  subject: { kind: 'other', title: name || 'Callback' },
                  request: input as JsonValue,
                  choices: []
                }
              }
            })
          }
        } else if (
          frame['kind'] === 'callback-cancelled' &&
          typeof frame['id'] === 'string'
        ) {
          const request = state.requests[frame['id']]
          if (request !== undefined) {
            if (state.heldTools[frame['id']] !== undefined) {
              delete state.heldTools[frame['id']]
            }
            delete state.pending[request]
            out.push({ type: 'request-closed', request, how: 'cancelled' })
          }
        } else if (
          frame['kind'] === 'callback-disposition' &&
          typeof frame['id'] === 'string'
        ) {
          const request = state.requests[frame['id']]
          const status = frame['status']
          if (
            request !== undefined &&
            (status === 'accepted' ||
              status === 'rejected' ||
              status === 'cancelled' ||
              status === 'late')
          ) {
            out.push({
              type: 'reply-disposition',
              request,
              status,
              ...(status === 'rejected' && frame['failure'] !== undefined
                ? { failure: frame['failure'] as Failure }
                : {})
            })
            if (status === 'accepted' && state.pending[request] !== undefined) {
              const pending = state.pending[request]
              if (
                pending?.name === 'question' &&
                pending.answered === true &&
                state.turn !== null
              )
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'question.answered',
                    vendorId: frame['id']
                  }),
                  event: {
                    type: 'question.answered',
                    questionId: request,
                    turnId: state.turn
                  }
                })
              delete state.pending[request]
              out.push({ type: 'request-closed', request, how: 'answered' })
            }
          }
        } else if (frame['kind'] === 'message') {
          const message = object(frame['message'])
          const type = message['type']
          const parentHelper =
            typeof message['parent_tool_use_id'] === 'string'
              ? message['parent_tool_use_id']
              : null
          let turn =
            parentHelper !== null &&
            state.helpers[parentHelper]?.background === true
              ? null
              : state.turn
          const commandId =
            type === 'command_lifecycle'
              ? message['command_uuid']
              : type === 'user'
                ? message['uuid']
                : undefined
          const steer =
            typeof commandId === 'string' ? state.steers[commandId] : undefined
          if (typeof commandId === 'string' && steer !== undefined) {
            const status = message['state']
            if (steer.stopped) {
              if (status === 'queued' && !steer.accepted) {
                out.push({
                  type: 'steer-queued',
                  commandId,
                  ...(steer.stopIds === undefined
                    ? {}
                    : { stopIds: steer.stopIds })
                })
                steer.accepted = true
                out.push({
                  type: 'steer-result',
                  commandId,
                  outcome: 'accepted'
                })
              }
              if (
                (status === 'cancelled' ||
                  type === 'user' ||
                  status === 'started') &&
                !steer.noticed
              ) {
                steer.noticed = true
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'notice',
                    vendorId: commandId
                  }),
                  event: {
                    type: 'notice',
                    message:
                      status === 'cancelled'
                        ? 'Claude Code cancelled the follow-up.'
                        : 'Claude Code started the follow-up after Stop; Hyper is stopping that turn.',
                    ...(turn === null ? {} : { turnId: turn })
                  }
                })
              }
              if (status === 'cancelled') {
                if (!steer.started)
                  out.push({ type: 'steer-cancelled', commandId })
                if (!steer.started && !steer.accepted)
                  out.push({
                    type: 'steer-result',
                    commandId,
                    outcome: 'missed'
                  })
                delete state.steers[commandId]
              } else if (status === 'started' || type === 'user') {
                if (!steer.accepted) {
                  steer.accepted = true
                  out.push({
                    type: 'steer-result',
                    commandId,
                    outcome: 'accepted'
                  })
                }
                if (!steer.started) {
                  steer.started = true
                  out.push({
                    type: 'steer-delivered',
                    commandId,
                    turnId: commandId
                  })
                }
                if (turn === null && state.cut === null) {
                  state.cut = commandId
                  state.turn = commandId
                  state.vendorPrompt = null
                  out.push(
                    { type: 'turn-started', turnId: commandId },
                    {
                      type: 'event',
                      key: sourceKey({
                        anchor,
                        kind: 'turn.started',
                        vendorId: commandId
                      }),
                      event: { type: 'turn.started', turnId: commandId }
                    }
                  )
                  out.push(
                    send(`cut/${commandId}`, {
                      kind: 'control',
                      id: `cut/${commandId}`,
                      method: 'interrupt'
                    })
                  )
                }
              }
              continue
            }
            const delivered =
              type === 'user' ||
              (type === 'command_lifecycle' &&
                status === 'started' &&
                turn !== null)
            if (!steer.accepted && (delivered || status === 'queued')) {
              if (status === 'queued')
                out.push({
                  type: 'steer-queued',
                  commandId,
                  ...(steer.stopIds === undefined
                    ? {}
                    : { stopIds: steer.stopIds })
                })
              steer.accepted = true
              out.push({
                type: 'steer-result',
                commandId,
                outcome: 'accepted'
              })
            }
            if (delivered) {
              if (turn === null) {
                state.turn = commandId
                state.vendorPrompt = null
                state.lastLimit = null
                turn = commandId
                out.push(
                  { type: 'turn-started', turnId: commandId },
                  {
                    type: 'event',
                    key: sourceKey({
                      anchor,
                      kind: 'turn.started',
                      vendorId: commandId
                    }),
                    event: { type: 'turn.started', turnId: commandId }
                  }
                )
              }
              const images =
                type === 'user'
                  ? imagesInContent(
                      (object(message['message'])['content'] ??
                        null) as JsonValue
                    )
                  : []
              out.push({
                type: 'steer-delivered',
                commandId,
                turnId: turn,
                ...(images.length === 0 ? {} : { images })
              })
              delete state.steers[commandId]
            } else if (status === 'cancelled') {
              if (!steer.accepted)
                out.push({
                  type: 'steer-result',
                  commandId,
                  outcome: 'missed'
                })
              delete state.steers[commandId]
            }
          }
          const stamps = Array.isArray(message['user_message_uuids'])
            ? message['user_message_uuids']
            : typeof message['user_message_uuid'] === 'string'
              ? [message['user_message_uuid']]
              : type === 'user' &&
                  typeof commandId === 'string' &&
                  state.promptStarts[commandId] !== undefined
                ? [commandId]
                : []
          // Claude says which command it starts. With no turn open, one of ours
          // that waited behind Claude's own work opens its turn here; any other
          // is Claude's own (a wakeup, a scheduled prompt), and opens a turn
          // Claude started, before its first frame. A prompt of ours written
          // meanwhile waits for its own start.
          const started =
            type === 'command_lifecycle' &&
            message['state'] === 'started' &&
            typeof message['command_uuid'] === 'string' &&
            message['command_uuid'].length > 0
              ? message['command_uuid']
              : null
          if (
            started !== null &&
            parentHelper === null &&
            state.turn === null &&
            state.cut === null
          ) {
            if (state.queuedPrompts[started] === true) {
              delete state.queuedPrompts[started]
              state.turn = started
              state.vendorPrompt = null
              state.lastLimit = null
              state.interrupted = false
              turn = started
              out.push(
                { type: 'turn-started', turnId: started, commandId: started },
                {
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'turn.started',
                    vendorId: started
                  }),
                  event: { type: 'turn.started', turnId: started }
                }
              )
            } else if (
              state.promptStarts[started] === undefined &&
              state.steers[started] === undefined
            ) {
              const id = `vendor/${started}`
              // Claude names a scheduler fire on its start frame.
              const cause: TurnCause | undefined =
                typeof message['wakeup_source'] === 'string'
                  ? { what: 'schedule' }
                  : state.vendorPrompt === null
                    ? undefined
                    : notificationCause(state.vendorPrompt)
              if (state.safeInitialPrompt === undefined)
                state.safeInitialPrompt = null
              state.turn = id
              state.lastLimit = null
              state.interrupted = false
              state.wakePending = false
              state.turnCause = cause !== undefined
              turn = id
              out.push(
                { type: 'turn-started', turnId: id },
                {
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'turn.started',
                    vendorId: id
                  }),
                  event: {
                    type: 'turn.started',
                    turnId: id,
                    startedBy: {
                      kind: 'vendor',
                      ...(cause === undefined ? {} : { cause })
                    }
                  }
                }
              )
              // Claude's prompt hook reports this command's prompt next,
              // unless it already came before this frame.
              if (state.vendorPrompt !== null) {
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'message.user',
                    vendorId: id
                  }),
                  event: {
                    type: 'message.user',
                    turnId: id,
                    text: state.vendorPrompt,
                    steer: false,
                    sentBy: { kind: 'vendor' }
                  }
                })
                state.vendorPrompt = null
              } else state.vendorPromptTurn = id
            }
          }
          // A command of Claude's own that ends with no result (its result
          // comes before this frame when it has one) still ends its turn.
          if (
            type === 'command_lifecycle' &&
            message['state'] === 'completed' &&
            typeof message['command_uuid'] === 'string' &&
            state.turn !== null &&
            state.turn === `vendor/${message['command_uuid']}`
          ) {
            endTurn(
              state.turn,
              state.cut !== null || state.interruptReason === 'stop'
                ? 'stopped'
                : 'completed'
            )
            turn = null
          }
          // A compaction names the messages it kept by these. A replayed one
          // may be from an earlier turn.
          const { uuid } = message
          if (
            (type === 'assistant' || type === 'user') &&
            parentHelper === null &&
            message['isReplay'] !== true &&
            state.turn !== null &&
            typeof uuid === 'string' &&
            !state.recentMessages.some(([known]) => known === uuid)
          ) {
            state.recentMessages.push([uuid, state.turn])
            if (state.recentMessages.length > trackedMessages)
              state.recentMessages.shift()
          }
          // Held work: Claude's background tasks, and the crons and wakeups the
          // model makes and cancels with its own tools.
          if (type === 'assistant' && parentHelper === null)
            for (const raw of (object(message['message'])['content'] ??
              []) as unknown[]) {
              const block = object(raw)
              if (
                block['type'] === 'tool_use' &&
                typeof block['id'] === 'string' &&
                ['Bash', 'Monitor', 'CronCreate'].includes(
                  String(block['name'])
                )
              )
                state.workCalls[block['id']] = {
                  name: String(block['name']),
                  input: object(block['input'])
                }
            }
          if (type === 'system' && parentHelper === null) {
            const subtype = message['subtype']
            const taskId =
              typeof message['task_id'] === 'string' ? message['task_id'] : null
            if (
              subtype === 'task_started' &&
              taskId !== null &&
              !state.work.ended?.[taskId]
            ) {
              // Claude's list can name the task a moment before its start
              // frame; the start frame has the full record.
              const known = state.work.tasks[taskId]
              const toolUseId =
                typeof message['tool_use_id'] === 'string'
                  ? message['tool_use_id']
                  : undefined
              const call =
                toolUseId === undefined ? undefined : state.workCalls[toolUseId]
              const input = call?.input ?? {}
              if (toolUseId !== undefined) delete state.workCalls[toolUseId]
              const work = taskWork({
                frame: message,
                toolName:
                  call?.name ??
                  (toolUseId === undefined
                    ? undefined
                    : state.toolNames[toolUseId]),
                command:
                  typeof input['command'] === 'string'
                    ? input['command']
                    : undefined,
                turnId: turn
              })
              state.work.tasks[taskId] = {
                work: work as JsonValue,
                ...(typeof message['run_id'] === 'string'
                  ? { runId: message['run_id'] }
                  : {}),
                ...(known?.reported ? { reported: true as const } : {})
              }
              if (typeof message['run_id'] === 'string')
                state.work.runs = latest({
                  ...state.work.runs,
                  [message['run_id']]: taskId
                })
              if (
                known?.reported &&
                JSON.stringify(known.work) !== JSON.stringify(work)
              )
                workEvent(anchor, { type: 'work.changed', work })
              if (message['is_backgrounded'] === true)
                reportTask(taskId, anchor)
            } else if (
              subtype === 'task_updated' &&
              taskId !== null &&
              object(message['patch'])['is_backgrounded'] === true
            )
              reportTask(taskId, anchor)
            else if (
              subtype === 'background_tasks_changed' &&
              Array.isArray(message['tasks'])
            ) {
              for (const entry of message['tasks']) {
                const listed = object(entry)
                if (typeof listed['task_id'] !== 'string') continue
                const id = listed['task_id']
                if (state.work.ended?.[id]) continue
                if (state.work.tasks[id] === undefined)
                  state.work.tasks[id] = {
                    work: taskWork({
                      frame: listed,
                      toolName: undefined,
                      command: undefined,
                      turnId: null
                    }) as JsonValue,
                    ...(typeof listed['run_id'] === 'string'
                      ? { runId: listed['run_id'] }
                      : {})
                  }
                reportTask(id, anchor)
              }
            } else if (subtype === 'task_notification' && taskId !== null)
              endTask(
                taskId,
                taskEndState(message['status']),
                message as JsonValue,
                anchor
              )
          }
          if (
            type === 'user' &&
            parentHelper === null &&
            Array.isArray(object(message['message'])['content'])
          ) {
            const result = object(message['tool_use_result'])
            for (const block of object(message['message'])['content'] as
              | unknown[]
              | []) {
              const toolUseId = object(block)['tool_use_id']
              if (
                object(block)['type'] !== 'tool_result' ||
                typeof toolUseId !== 'string'
              )
                continue
              const tool =
                state.workCalls[toolUseId]?.name ?? state.toolNames[toolUseId]
              if (tool === 'CronCreate') {
                const work = createdScheduleWork({
                  result,
                  toolInput: state.workCalls[toolUseId]?.input ?? {},
                  toolCallId: toolUseId,
                  turnId: turn
                })
                delete state.workCalls[toolUseId]
                if (
                  work !== undefined &&
                  state.work.schedules[work.workId] === undefined
                ) {
                  state.work.schedules[work.workId] = work as JsonValue
                  workEvent(anchor, { type: 'work.changed', work })
                }
              } else if (
                tool === 'CronDelete' &&
                typeof result['id'] === 'string'
              ) {
                const workId = result['id']
                if (state.work.schedules[workId] !== undefined) {
                  delete state.work.schedules[workId]
                  workEvent(anchor, {
                    type: 'work.ended',
                    workId,
                    state: 'cancelled',
                    raw: result as JsonValue
                  })
                } else state.work.cancelled[workId] = true
              } else if (
                tool === 'ScheduleWakeup' &&
                result['stopped'] === true
              ) {
                // stop: true cancels the pending wakeups, Claude's loop entries.
                for (const [workId, held] of Object.entries(
                  state.work.schedules
                ))
                  if (object(object(held)['raw'])['loop'] === true) {
                    delete state.work.schedules[workId]
                    workEvent(anchor, {
                      type: 'work.ended',
                      workId,
                      state: 'cancelled',
                      raw: result as JsonValue
                    })
                  }
              }
            }
          }
          if (
            type === 'command_lifecycle' &&
            (message['state'] === 'started' ||
              message['state'] === 'completed') &&
            typeof message['command_uuid'] === 'string' &&
            state.promptStarts[message['command_uuid']] !== undefined
          ) {
            if (message['state'] === 'started')
              confirmPrompt(
                out,
                anchor,
                message['command_uuid'],
                message['command_uuid'],
                value as JsonValue
              )
            state.promptStarts[message['command_uuid']] = true
            if (message['command_uuid'] === state.turn) {
              state.wakePending = false
              state.wakeModel = null
            }
          }
          for (const id of stamps)
            if (
              typeof id === 'string' &&
              state.promptStarts[id] !== undefined &&
              !(
                type === 'result' &&
                message['startup_failure_reason'] === 'resume_target_not_found'
              )
            ) {
              if (id === state.turn && state.promptStarts[id] === false) {
                const evidence = jsonValueSchema.safeParse(value)
                if (evidence.success)
                  confirmPrompt(out, anchor, id, id, evidence.data)
              }
              state.promptStarts[id] = true
              if (id === state.turn) {
                state.wakePending = false
                state.wakeModel = null
              }
            }
          const knownPrior =
            state.turn !== null &&
            !stamps.includes(state.turn) &&
            stamps.some(
              id =>
                typeof id === 'string' && state.promptStarts[id] !== undefined
            )
          if (
            type === 'system' &&
            message['subtype'] === 'task_notification' &&
            (state.turn === null || state.promptStarts[state.turn] === false)
          )
            state.wakePending = true
          if (
            type === 'stream_event' &&
            object(message['event'])['type'] === 'message_start' &&
            parentHelper === null &&
            state.turn === null &&
            stamps.length === 0
          ) {
            const messageId = object(object(message['event'])['message'])['id']
            const id = `vendor/${typeof messageId === 'string' && messageId.length > 0 ? messageId : sourceKey({ anchor, kind: 'turn' })}`
            // A task's wake is named by the exact tags of its prompt, when the
            // prompt hook reported one.
            const cause =
              state.vendorPrompt === null
                ? undefined
                : notificationCause(state.vendorPrompt)
            if (state.safeInitialPrompt === undefined)
              state.safeInitialPrompt = null
            state.turn = id
            state.lastLimit = null
            state.interrupted = false
            state.wakePending = false
            state.turnCause = cause !== undefined
            turn = id
            out.push(
              { type: 'turn-started', turnId: id },
              {
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'turn.started',
                  vendorId: id
                }),
                event: {
                  type: 'turn.started',
                  turnId: id,
                  startedBy: {
                    kind: 'vendor',
                    ...(cause === undefined ? {} : { cause })
                  }
                }
              }
            )
            if (state.vendorPrompt !== null)
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'message.user',
                  vendorId: id
                }),
                event: {
                  type: 'message.user',
                  turnId: id,
                  text: state.vendorPrompt,
                  steer: false,
                  sentBy: { kind: 'vendor' }
                }
              })
            state.vendorPrompt = null
          }
          // A prompt whose turn ended before it opened one is not carried on.
          if (type === 'result' && state.turn === null)
            state.vendorPrompt = null
          const beforePrompt =
            state.turn !== null &&
            parentHelper === null &&
            ['stream_event', 'assistant', 'user', 'result'].includes(
              String(type)
            ) &&
            (knownPrior ||
              (state.wakePending &&
                state.promptStarts[state.turn] === false &&
                stamps.length === 0))
          const overlapWake = beforePrompt && !knownPrior && state.wakePending
          if (
            !beforePrompt &&
            parentHelper === null &&
            turn !== null &&
            state.safeInitialPrompt === turn &&
            (type === 'stream_event' || type === 'assistant')
          )
            confirmPrompt(out, anchor, turn, turn, value as JsonValue)
          if (beforePrompt && !overlapWake)
            turn =
              (stamps.find(
                id =>
                  typeof id === 'string' &&
                  state.promptStarts[id] !== undefined &&
                  id !== state.turn
              ) as string | undefined) ?? state.lastClosedTurn
          if (beforePrompt && !overlapWake && type === 'stream_event') continue
          if (
            type === 'stream_event' &&
            message['parent_tool_use_id'] == null &&
            object(message['event'])['type'] === 'message_start'
          ) {
            const generation = object(object(message['event'])['message'])['id']
            if (typeof generation === 'string') state.generation = generation
          }
          // A compaction that waited for a turn: Claude says it is compacting
          // before it stamps the command that asked, so its turn starts here.
          const compacting =
            type === 'system' &&
            message['subtype'] === 'status' &&
            message['status'] === 'compacting' &&
            state.turn === null
              ? Object.keys(state.queuedPrompts)
                  .filter(id => state.compactCommands[id] === true)
                  .slice(0, 1)
              : []
          for (const id of [...compacting, ...stamps]) {
            if (
              typeof id !== 'string' ||
              state.queuedPrompts[id] !== true ||
              state.turn !== null
            )
              continue
            delete state.queuedPrompts[id]
            state.turn = id
            state.vendorPrompt = null
            state.lastLimit = null
            state.interrupted = false
            turn = id
            out.push(
              { type: 'turn-started', turnId: id, commandId: id },
              {
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'turn.started',
                  vendorId: id
                }),
                event: { type: 'turn.started', turnId: id }
              }
            )
          }
          for (const id of stamps) {
            if (typeof id !== 'string') continue
            const pending = state.steers[id]
            if (pending === undefined || pending.stopped) continue
            if (state.turn === null) {
              state.turn = id
              state.vendorPrompt = null
              state.lastLimit = null
              turn = id
              out.push(
                { type: 'turn-started', turnId: id },
                {
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'turn.started',
                    vendorId: id
                  }),
                  event: { type: 'turn.started', turnId: id }
                }
              )
            }
            if (!pending.accepted)
              out.push({
                type: 'steer-result',
                commandId: id,
                outcome: 'accepted'
              })
            out.push({
              type: 'steer-delivered',
              commandId: id,
              turnId: state.turn
            })
            delete state.steers[id]
          }
          for (const id of stamps)
            if (
              typeof id === 'string' &&
              state.steers[id]?.stopped &&
              !state.steers[id]?.noticed
            ) {
              const pending = state.steers[id]
              if (pending !== undefined) pending.noticed = true
              out.push({
                type: 'event',
                key: sourceKey({ anchor, kind: 'notice', vendorId: id }),
                event: {
                  type: 'notice',
                  message:
                    'Claude Code started the follow-up after Stop; Hyper is stopping that turn.',
                  ...(turn === null ? {} : { turnId: turn })
                }
              })
            }
          if (
            state.cut === null &&
            state.turn === null &&
            stamps.length > 0 &&
            stamps.every(
              (id: unknown) =>
                typeof id === 'string' && state.steers[id]?.stopped
            )
          ) {
            const id = String(stamps[0])
            const pending = state.steers[id]
            const turnId =
              state.legacyCut === `cut/${id}` ? state.legacyCut : id
            if (pending !== undefined && !pending.started) {
              if (!pending.accepted)
                out.push({
                  type: 'steer-result',
                  commandId: id,
                  outcome: 'accepted'
                })
              pending.accepted = true
              pending.started = true
              out.push({ type: 'steer-delivered', commandId: id, turnId })
            }
            state.cut = id
            state.turn = turnId
            state.vendorPrompt = null
            turn = turnId
            out.push({ type: 'turn-started', turnId })
            if (type !== 'result')
              out.push(
                send(`cut/${id}`, {
                  kind: 'control',
                  id: `cut/${id}`,
                  method: 'interrupt'
                })
              )
          }
          if (state.cut !== null && type !== 'result') continue
          if (type === 'rate_limit_event') {
            const now = entry.stamp.wallMs
            const reported = ClaudeLimits.windows(
              message['rate_limit_info'],
              now
            )
            state.lastLimit = ClaudeLimits.blocking(
              message['rate_limit_info'],
              reported.windows
            )
            if (reported.windows.length > 0) {
              state.limits = mergeLimitWindows(
                state.limits,
                reported.windows,
                now
              )
              out.push({
                type: 'event',
                key: sourceKey({ anchor, kind: 'limits' }),
                event: {
                  type: 'limits',
                  ...(turn === null ? {} : { turnId: turn }),
                  plan: null,
                  windows: state.limits
                }
              })
            }
            if (reported.windows.length === 0 || reported.dropped.length > 0) {
              const method =
                reported.windows.length === 0
                  ? 'rate_limit_event: no windows'
                  : `rate_limit_event: ${reported.dropped.join('; ')}`
              out.push({
                type: 'event',
                key: sourceKey({ anchor, kind: 'diagnostic.unmapped' }),
                event: {
                  type: 'diagnostic.unmapped',
                  ...(turn === null ? {} : { turnId: turn }),
                  method
                }
              })
            }
          } else if (
            type === 'system' &&
            [
              'api_retry',
              'session_writes_lost',
              'model_refusal_no_fallback',
              'permission_denied'
            ].includes(String(message['subtype']))
          ) {
            const subtype = String(message['subtype'])
            const original =
              subtype === 'api_retry'
                ? message['error']
                : subtype === 'model_refusal_no_fallback'
                  ? message['content']
                  : subtype === 'permission_denied'
                    ? message['message']
                    : message['error_code']
            const words = typeof original === 'string' ? original : ''
            const lost = Array.isArray(message['lost'])
              ? message['lost']
                  .filter((item): item is string => typeof item === 'string')
                  .join(', ')
              : ''
            const text =
              subtype === 'api_retry'
                ? `Claude is retrying (${words || 'unknown error'}).`
                : subtype === 'session_writes_lost'
                  ? `Claude could not save ${lost || 'session data'}${words ? ` (${words})` : ''}.`
                  : words ||
                    (subtype === 'permission_denied'
                      ? 'Claude denied a tool.'
                      : 'Claude refused the request.')
            // Claude waiting inside the turn for a usage limit to reset.
            const waiting =
              subtype === 'api_retry'
                ? ClaudeFailure.usageLimitWait(message['usage_limit'])
                : null
            out.push({
              type: 'event',
              key: sourceKey({ anchor, kind: 'error' }),
              event: {
                type: 'error',
                ...(turn === null ? {} : { turnId: turn }),
                message: text,
                retrying: subtype === 'api_retry',
                failure: {
                  kind:
                    waiting !== null
                      ? 'limit-reached'
                      : subtype === 'api_retry'
                        ? ClaudeFailure.kindOf(words)
                        : 'other',
                  message: text,
                  provider: 'claude',
                  ...waiting,
                  raw: message as JsonValue
                }
              }
            })
          } else if (
            type === 'system' &&
            (message['subtype'] === 'notification' ||
              message['subtype'] === 'informational')
          ) {
            const text =
              message['subtype'] === 'notification'
                ? message['text']
                : message['content']
            if (typeof text === 'string' && text.length > 0)
              out.push({
                type: 'event',
                key: sourceKey({ anchor, kind: 'notice' }),
                event: {
                  type: 'notice',
                  ...(turn === null ? {} : { turnId: turn }),
                  message: text
                }
              })
          } else if (
            type === 'system' &&
            message['subtype'] === 'model_refusal_fallback'
          ) {
            const content =
              typeof message['content'] === 'string' ? message['content'] : ''
            out.push({
              type: 'event',
              key: sourceKey({ anchor, kind: 'notice' }),
              event: {
                type: 'notice',
                ...(turn === null ? {} : { turnId: turn }),
                message:
                  content ||
                  'Claude refused the request and is retrying on another model.'
              }
            })
          } else if (
            type === 'system' &&
            message['parent_tool_use_id'] == null &&
            message['subtype'] === 'status' &&
            message['status'] === 'compacting'
          ) {
            if (state.compaction === null) {
              state.compaction = sourceKey({
                anchor,
                kind: 'compaction.attempt'
              })
              out.push({
                type: 'event',
                key: sourceKey({ anchor, kind: 'compaction.started' }),
                event: {
                  type: 'compaction.started',
                  turnId: turn,
                  attemptId: state.compaction,
                  ...requestedCompaction(state, turn)
                }
              })
            }
          } else if (
            type === 'system' &&
            message['parent_tool_use_id'] == null &&
            state.compaction !== null &&
            (message['subtype'] === 'compact_boundary' ||
              (message['subtype'] === 'status' &&
                message['compact_result'] === 'failed'))
          ) {
            const failed = message['subtype'] === 'status'
            const facts = failed ? {} : object(message['compact_metadata'])
            const count = (value: unknown) =>
              typeof value === 'number' && Number.isInteger(value) && value >= 0
                ? value
                : undefined
            const tokensBefore = count(facts['pre_tokens'])
            const tokensAfter = count(facts['post_tokens'])
            const kept = failed
              ? undefined
              : keptTurns(facts, turnsBegun(), state.recentMessages)
            const requested = requestedCompaction(state, turn)
            const trigger =
              facts['trigger'] === 'manual' || facts['trigger'] === 'auto'
                ? facts['trigger']
                : requested.trigger
            out.push({
              type: 'event',
              key: sourceKey({ anchor, kind: 'compaction.finished' }),
              event: {
                type: 'compaction.finished',
                turnId: turn,
                attemptId: state.compaction,
                outcome: failed ? 'failed' : 'completed',
                message:
                  failed && typeof message['compact_error'] === 'string'
                    ? message['compact_error']
                    : null,
                ...(requested.commandId === undefined
                  ? {}
                  : { commandId: requested.commandId }),
                ...(trigger === undefined ? {} : { trigger }),
                ...(tokensBefore === undefined ? {} : { tokensBefore }),
                ...(tokensAfter === undefined ? {} : { tokensAfter }),
                ...(typeof facts['duration_ms'] === 'number' &&
                facts['duration_ms'] >= 0
                  ? { durationMs: facts['duration_ms'] }
                  : {}),
                ...(kept === undefined ? {} : { keptTurns: kept }),
                ...(state.compactionSummary === null || failed
                  ? {}
                  : { summary: state.compactionSummary })
              }
            })
            state.compaction = null
            state.compactionSummary = null
          } else if (
            type === 'system' &&
            message['subtype'] === 'init' &&
            typeof message['session_id'] === 'string'
          ) {
            state.session = message['session_id']
            if (Array.isArray(message['mcp_servers'])) {
              const vendorKind = `system/${message['subtype']}`
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'notice',
                  vendorId: 'mcp-servers'
                }),
                event: {
                  type: 'notice',
                  message: vendorKind,
                  vendorKind,
                  mcpServers: message['mcp_servers'] as JsonValue,
                  ...(turn === null ? {} : { turnId: turn })
                }
              })
              for (const [ordinal, raw] of message['mcp_servers'].entries()) {
                const server = object(raw)
                const name = server['name'],
                  status = server['status']
                if (
                  typeof name !== 'string' ||
                  name.length === 0 ||
                  (status !== 'failed' && status !== 'needs-auth') ||
                  Object.hasOwn(state.reportedMcp, name)
                )
                  continue
                Object.defineProperty(state.reportedMcp, name, {
                  value: true,
                  enumerable: true,
                  configurable: true
                })
                const text =
                  status === 'failed'
                    ? `The MCP server '${name}' failed to start.`
                    : `The MCP server '${name}' needs you to sign in.`
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'mcp-error',
                    vendorId: name,
                    ordinal
                  }),
                  event: {
                    type: 'error',
                    ...(turn === null ? {} : { turnId: turn }),
                    message: text,
                    retrying: false,
                    failure: {
                      kind: 'other',
                      message: text,
                      provider: 'claude',
                      raw: message as JsonValue
                    }
                  }
                })
              }
            }
            if (typeof message['permissionMode'] === 'string') {
              state.settings['permissionMode'] = message['permissionMode']
              state.settings['settings'] = selectionWithMode(
                object(state.settings['settings']),
                message['permissionMode']
              )
            }
            out.push({
              type: 'vendor-session',
              resume: { vendorSessionId: message['session_id'] }
            })
            if (state.resume !== null) {
              state.resumeConfirmed = state.session === state.resume
              out.push({
                type: 'resume-status',
                status: state.resumeConfirmed ? 'confirmed' : 'unknown'
              })
            }
          } else if (
            type === 'system' &&
            message['subtype'] === 'task_started' &&
            typeof message['task_id'] === 'string' &&
            ((typeof message['task_type'] === 'string' &&
              ['local_agent', 'local_bash', 'local_workflow'].includes(
                message['task_type']
              )) ||
              (typeof message['subagent_type'] === 'string' &&
                message['subagent_type'].length > 0)) &&
            !(
              message['task_type'] === 'local_bash' &&
              message['is_backgrounded'] === false &&
              typeof message['tool_use_id'] === 'string' &&
              state.toolNames[message['tool_use_id']] !== undefined
            )
          ) {
            const taskId = message['task_id']
            const background =
              message['task_type'] === 'local_bash' ||
              message['task_type'] === 'local_workflow'
            const helperId = background
              ? taskId
              : typeof message['tool_use_id'] === 'string'
                ? message['tool_use_id']
                : taskId
            if (state.helpers[helperId] === undefined) {
              const name =
                typeof message['description'] === 'string' &&
                message['description'].length
                  ? message['description']
                  : null
              state.helpers[helperId] = {
                taskId,
                name,
                background: background || message['is_backgrounded'] === true
              }
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'helper.started',
                  vendorId: helperId
                }),
                event: {
                  type: 'helper.started',
                  helperId,
                  ...(turn === null ? {} : { turnId: turn }),
                  ...(name === null ? {} : { name })
                }
              })
            } else {
              state.helpers[helperId] = {
                ...state.helpers[helperId],
                taskId,
                background:
                  background ||
                  message['is_backgrounded'] === true ||
                  state.helpers[helperId]?.background === true
              }
            }
            for (const held of Object.values(state.heldTools))
              dispatchHeld(held)
          } else if (
            type === 'system' &&
            message['subtype'] === 'task_updated' &&
            object(message['patch'])['is_backgrounded'] === true
          ) {
            const helper = Object.values(state.helpers).find(
              item => item.taskId === message['task_id']
            )
            if (helper !== undefined) helper.background = true
          } else if (
            type === 'system' &&
            message['subtype'] === 'task_notification' &&
            typeof message['task_id'] === 'string'
          ) {
            const helperId =
              Object.keys(state.helpers).find(
                id => state.helpers[id]?.taskId === message['task_id']
              ) ??
              (typeof message['tool_use_id'] === 'string'
                ? message['tool_use_id']
                : message['task_id'])
            if (state.helpers[helperId] !== undefined) {
              delete state.helpers[helperId]
              const outcome =
                message['status'] === 'completed'
                  ? 'completed'
                  : message['status'] === 'stopped'
                    ? 'stopped'
                    : 'failed'
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'helper.completed',
                  vendorId: helperId
                }),
                event: {
                  type: 'helper.completed',
                  helperId,
                  ...(turn === null ? {} : { turnId: turn }),
                  outcome
                }
              })
            }
          } else if (
            type === 'stream_event' &&
            (turn !== null || typeof message['parent_tool_use_id'] === 'string')
          ) {
            const event = object(message['event'])
            const delta = object(event['delta'])
            const index = event['index']
            const helper =
              typeof message['parent_tool_use_id'] === 'string'
                ? message['parent_tool_use_id']
                : null
            const id = String(message['api_message_id'] ?? 'message')
            const blockIndex = typeof index === 'number' ? index : 0
            const key = blockKey(helper, id)
            const blocks = state.blocks[key] ?? []
            state.blocks[key] = blocks
            const blockType =
              event['type'] === 'content_block_start'
                ? String(object(event['content_block'])['type'] ?? '')
                : delta['type'] === 'text_delta'
                  ? 'text'
                  : delta['type'] === 'thinking_delta'
                    ? 'thinking'
                    : ''
            let current = blocks.findLast(
              block =>
                block.index === blockIndex &&
                block.type === blockType &&
                !block.claimed
            )
            if (
              blockType &&
              current === undefined &&
              (event['type'] === 'content_block_start' ||
                event['type'] === 'content_block_delta')
            ) {
              current = {
                index: blockIndex,
                type: blockType,
                claimed: false,
                item: newItem(helper, id, blockIndex, blockType)
              }
              blocks.push(current)
            }
            const item =
              current?.item ?? newItem(helper, id, blockIndex, blockType)
            if (event['type'] === 'content_block_start') {
              const start = streamStart(
                event as unknown as Parameters<typeof streamStart>[0]
              )
              if (
                start !== null &&
                (start.kind === 'text' ||
                  state.reasoningStarted[item] === undefined)
              ) {
                const text = start.kind === 'text' ? start.text : ''
                if (start.kind === 'reasoning')
                  state.reasoningStarted[item] = true
                state.items[item] = (state.items[item] ?? '') + text
                if (start.kind === 'text')
                  state.unfinishedText[item] = {
                    text: (state.unfinishedText[item]?.text ?? '') + text,
                    helper
                  }
                out.push({
                  type: 'event',
                  vendorItemId: item,
                  key: sourceKey({ anchor, kind: 'delta', vendorId: item }),
                  event: {
                    type:
                      start.kind === 'text' ? 'text.delta' : 'reasoning.delta',
                    itemId: item,
                    text,
                    ...(turn === null ? {} : { turnId: turn }),
                    ...(helper === null ? {} : { helperId: helper })
                  }
                })
              }
            }
            if (
              event['type'] === 'content_block_delta' &&
              (delta['type'] === 'text_delta' ||
                delta['type'] === 'thinking_delta')
            ) {
              const text = String(
                delta['type'] === 'text_delta'
                  ? (delta['text'] ?? '')
                  : (delta['thinking'] ?? '')
              )
              state.items[item] = (state.items[item] ?? '') + text
              if (delta['type'] === 'text_delta')
                state.unfinishedText[item] = {
                  text: (state.unfinishedText[item]?.text ?? '') + text,
                  helper
                }
              out.push({
                type: 'event',
                vendorItemId: item,
                key: sourceKey({ anchor, kind: 'delta', vendorId: item }),
                event: {
                  type:
                    delta['type'] === 'text_delta'
                      ? 'text.delta'
                      : 'reasoning.delta',
                  itemId: item,
                  text,
                  ...(turn === null ? {} : { turnId: turn }),
                  ...(helper === null ? {} : { helperId: helper })
                }
              })
            }
          } else if (type === 'assistant') {
            const msg = object(message['message'])
            const content = Array.isArray(msg['content']) ? msg['content'] : []
            if (
              beforePrompt &&
              typeof msg['model'] === 'string' &&
              msg['model'].length > 0
            )
              state.wakeModel = msg['model']
            if (
              !beforePrompt &&
              turn !== null &&
              message['parent_tool_use_id'] == null
            ) {
              state.assistantEvidence =
                typeof message['error'] === 'string'
                  ? {
                      error: message['error'] as SDKAssistantMessageError,
                      raw: captureThrownError(message),
                      apiErrorMessage: message['is_api_error_message'] === true,
                      generation:
                        typeof msg['id'] === 'string' ? msg['id'] : '',
                      stamps: stamps.filter(
                        (stamp): stamp is string => typeof stamp === 'string'
                      )
                    }
                  : null
            }
            if (
              !beforePrompt &&
              turn !== null &&
              message['parent_tool_use_id'] == null &&
              message['error'] === undefined &&
              typeof msg['model'] === 'string' &&
              msg['model'].length > 0 &&
              msg['model'] !== '<synthetic>'
            )
              state.usageModel = msg['model']
            if (
              !beforePrompt &&
              turn !== null &&
              message['parent_tool_use_id'] == null &&
              typeof message['uuid'] === 'string'
            )
              state.lastAssistant = content.some(
                raw => object(raw)['type'] === 'tool_use'
              )
                ? null
                : message['uuid']
            for (const [index, raw] of content.entries()) {
              const block = object(raw)
              if (
                block['type'] === 'tool_use' &&
                typeof block['id'] === 'string' &&
                typeof block['name'] === 'string'
              ) {
                state.toolNames[block['id']] = block['name']
                const host = state.tools.find(
                  tool =>
                    qualifiedHostTool(state.hostServerName, tool.name) ===
                    block['name']
                )
                if (
                  block['name'].startsWith(
                    qualifiedHostTool(state.hostServerName, '')
                  )
                )
                  state.toolAvailability[block['id']] = host !== undefined
                const selected =
                  host === undefined
                    ? undefined
                    : toolIdFor(state.tools, host.name)
                if (selected !== undefined)
                  state.toolIds[block['id']] ??= selected
                if (typeof message['parent_tool_use_id'] === 'string')
                  state.attribution[block['id']] = message['parent_tool_use_id']
                if (
                  turn !== null &&
                  block['name'] === 'Agent' &&
                  state.helpers[block['id']] === undefined
                ) {
                  const name = helperName(
                    parseToolInput(block['name'], block['input'])
                  )
                  state.helpers[block['id']] = { taskId: null, name }
                  out.push({
                    type: 'event',
                    key: sourceKey({
                      anchor,
                      kind: 'helper.started',
                      vendorId: block['id']
                    }),
                    event: {
                      type: 'helper.started',
                      turnId: turn,
                      helperId: block['id'],
                      name
                    }
                  })
                }
                if (
                  (turn !== null ||
                    beforePrompt ||
                    typeof message['parent_tool_use_id'] === 'string') &&
                  block['name'] !== 'Agent' &&
                  state.activeTools[block['id']] === undefined &&
                  state.closedTools[block['id']] === undefined
                ) {
                  const helper =
                    typeof message['parent_tool_use_id'] === 'string'
                      ? message['parent_tool_use_id']
                      : null
                  const input = parseToolInput(block['name'], block['input'])
                  const subject = toolSubjectOf(input)
                  state.activeTools[block['id']] = {
                    name: block['name'],
                    input: (block['input'] ?? null) as JsonValue,
                    helper
                  }
                  out.push({
                    type: 'event',
                    key: sourceKey({
                      anchor,
                      kind: 'tool.started',
                      vendorId: block['id']
                    }),
                    event: {
                      type: 'tool.started',
                      ...(turn === null ? {} : { turnId: turn }),
                      toolCallId: block['id'],
                      name: host?.name ?? block['name'],
                      ...(host === undefined
                        ? { kind: toolKindOf(block['name']) }
                        : {
                            kind: 'host' as const,
                            nativeName: block['name']
                          }),
                      input: toolInputOf(input),
                      ...(subject === undefined ? {} : { subject }),
                      ...(helper === null ? {} : { helperId: helper })
                    }
                  })
                }
                for (const held of Object.values(state.heldTools))
                  if (held.callId === block['id']) dispatchHeld(held)
              }
              if (
                (turn === null &&
                  !beforePrompt &&
                  typeof message['parent_tool_use_id'] !== 'string') ||
                (block['type'] !== 'text' && block['type'] !== 'thinking')
              )
                continue
              const id = String(msg['id'] ?? 'message')
              const helper =
                typeof message['parent_tool_use_id'] === 'string'
                  ? message['parent_tool_use_id']
                  : null
              const streamed = state.blocks[blockKey(helper, id)]?.find(
                candidate =>
                  !candidate.claimed && candidate.type === block['type']
              )
              if (streamed !== undefined) streamed.claimed = true
              const item =
                streamed?.item ??
                newItem(helper, id, index, String(block['type']))
              const text = String(
                block['type'] === 'text'
                  ? (block['text'] ?? '')
                  : (block['thinking'] ?? '')
              )
              if (block['type'] === 'text') delete state.unfinishedText[item]
              if (beforePrompt && !overlapWake) {
                if (block['type'] === 'text' && text.length > 0)
                  out.push({
                    type: 'event',
                    key: sourceKey({
                      anchor,
                      kind: 'notice',
                      vendorId: item
                    }),
                    event: {
                      type: 'notice',
                      message: text,
                      ...(turn === null ? {} : { turnId: turn })
                    }
                  })
                continue
              }
              out.push({
                type: 'final',
                vendorItemId: item,
                key: sourceKey({
                  anchor,
                  kind: 'final',
                  vendorId: item,
                  ordinal: index
                }),
                event: {
                  type:
                    block['type'] === 'text'
                      ? 'text.completed'
                      : 'reasoning.completed',
                  itemId: item,
                  text,
                  ...(turn === null ? {} : { turnId: turn }),
                  ...(helper === null ? {} : { helperId: helper })
                }
              })
            }
            if (
              (turn !== null ||
                typeof message['parent_tool_use_id'] === 'string') &&
              content.some(raw => {
                const type = object(raw)['type']
                return (
                  typeof type === 'string' &&
                  (type === 'server_tool_use' ||
                    type === 'mcp_tool_use' ||
                    type.endsWith('_tool_result') ||
                    type === 'container_upload')
                )
              })
            ) {
              const helper =
                typeof message['parent_tool_use_id'] === 'string'
                  ? message['parent_tool_use_id']
                  : null
              const pieces = assistantBlocks(
                message as unknown as SDKAssistantMessage,
                0
              ).servers
              const startServer = (start: ReturnType<typeof unseenStart>) => {
                if (
                  !start.id ||
                  state.activeTools[start.id] !== undefined ||
                  state.closedTools[start.id] !== undefined
                )
                  return
                state.activeTools[start.id] = {
                  name: start.name,
                  input: start.serverInput ?? null,
                  helper
                }
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'tool.started',
                    vendorId: start.id
                  }),
                  event: {
                    type: 'tool.started',
                    ...(turn === null ? {} : { turnId: turn }),
                    toolCallId: start.id,
                    name: start.name,
                    kind: start.kind,
                    input: start.input,
                    ...(start.subject === undefined
                      ? {}
                      : { subject: start.subject }),
                    ...(helper === null ? {} : { helperId: helper })
                  }
                })
              }
              for (const [ordinal, piece] of pieces.entries()) {
                if (piece.phase === 'start') {
                  startServer(piece.start)
                  continue
                }
                if (state.closedTools[piece.id]) continue
                if (state.activeTools[piece.id] === undefined)
                  startServer(unseenStart(piece.block, piece.id))
                const tool = state.activeTools[piece.id]
                if (tool === undefined) continue
                const finish = describeServerFinish(
                  piece.block,
                  tool.input ?? undefined
                )
                const status = !finish.failed
                  ? 'completed'
                  : state.interruptReason === null
                    ? 'failed'
                    : 'stopped'
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'tool.completed',
                    vendorId: piece.id,
                    ordinal
                  }),
                  event: {
                    type: 'tool.completed',
                    ...(turn === null ? {} : { turnId: turn }),
                    toolCallId: piece.id,
                    output: finish.output,
                    status,
                    ...(finish.exitCode === undefined || status === 'stopped'
                      ? {}
                      : { exitCode: finish.exitCode }),
                    ...(tool.helper === null ? {} : { helperId: tool.helper }),
                    ...finish.body
                  }
                })
                delete state.activeTools[piece.id]
                state.closedTools[piece.id] = true
              }
            }
            if (typeof message['error'] === 'string') {
              const helper =
                typeof message['parent_tool_use_id'] === 'string'
                  ? message['parent_tool_use_id']
                  : null
              out.push({
                type: 'event',
                key: sourceKey({ anchor, kind: 'error' }),
                event: {
                  type: 'error',
                  message: message['error'] || 'Claude reported an error.',
                  retrying: false,
                  ...(turn === null ? {} : { turnId: turn }),
                  ...(helper === null ? {} : { helperId: helper })
                }
              })
            }
          } else if (
            type === 'user' &&
            (turn !== null || typeof message['parent_tool_use_id'] === 'string')
          ) {
            const content = object(message['message'])['content']
            // The goal's checker says its condition is not met yet, and why:
            // the reason the model keeps going. Its words, unchanged.
            if (message['goal_not_met'] === true) {
              const said =
                typeof content === 'string'
                  ? content
                  : Array.isArray(content)
                    ? content
                        .map(block => object(block))
                        .filter(block => block['type'] === 'text')
                        .map(block => String(block['text'] ?? ''))
                        .join('\n')
                    : ''
              if (said.length > 0)
                out.push({
                  type: 'event',
                  key: sourceKey({ anchor, kind: 'goal-not-met' }),
                  event: {
                    type: 'notice',
                    kind: 'goal-not-met',
                    message: said,
                    ...(turn === null ? {} : { turnId: turn })
                  }
                })
            }
            const results =
              toolResultsOf(message as unknown as SDKUserMessage) ?? []
            for (const [ordinal, result] of results.entries()) {
              if (state.helpers[result.toolUseId] !== undefined) {
                const receipt = object(message['tool_use_result'])
                if (
                  receipt['isAsync'] === true ||
                  receipt['status'] === 'async_launched' ||
                  state.helpers[result.toolUseId]?.background === true
                ) {
                  const helper = state.helpers[result.toolUseId]
                  if (helper !== undefined) helper.background = true
                  continue
                }
                delete state.helpers[result.toolUseId]
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'helper.completed',
                    vendorId: result.toolUseId,
                    ordinal
                  }),
                  event: {
                    type: 'helper.completed',
                    ...(turn === null ? {} : { turnId: turn }),
                    helperId: result.toolUseId,
                    outcome: result.isError
                      ? state.interruptReason === null
                        ? 'failed'
                        : 'stopped'
                      : 'completed'
                  }
                })
                continue
              }
              const tool = state.activeTools[result.toolUseId]
              if (tool === undefined) continue
              delete state.activeTools[result.toolUseId]
              state.closedTools[result.toolUseId] = true
              const input = parseToolInput(tool.name, tool.input)
              const body = (message['tool_use_result'] ??
                null) as JsonValue | null
              const mapped = clientToolBody(
                tool.name,
                body,
                input.kind === 'path' ? input.path : undefined,
                result.content
              )
              const declared = state.mcpTools[result.toolUseId]
              delete state.mcpTools[result.toolUseId]
              const page =
                mapped.body.page ??
                (declared === undefined ? undefined : declaredPage(declared))
              const exitCode = body === null ? undefined : exitCodeOf(body)
              const status = !result.isError
                ? 'completed'
                : state.interruptReason !== null || state.interrupted
                  ? 'stopped'
                  : 'failed'
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor,
                  kind: 'tool.completed',
                  vendorId: result.toolUseId,
                  ordinal
                }),
                event: {
                  type: 'tool.completed',
                  ...(turn === null ? {} : { turnId: turn }),
                  toolCallId: result.toolUseId,
                  output: result.output,
                  status,
                  ...(exitCode === undefined || status === 'stopped'
                    ? {}
                    : { exitCode }),
                  ...(tool.helper === null ? {} : { helperId: tool.helper }),
                  ...mapped.body,
                  ...(page === undefined ? {} : { page })
                }
              })
              for (const method of mapped.unmapped ?? [])
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: `diagnostic.unmapped:${method}`,
                    vendorId: result.toolUseId,
                    ordinal
                  }),
                  event: {
                    type: 'diagnostic.unmapped',
                    ...(turn === null ? {} : { turnId: turn }),
                    method
                  }
                })
            }
            for (const [index, raw] of (Array.isArray(content)
              ? content
              : []
            ).entries()) {
              const result = object(raw)
              const id = result['tool_use_id']
              const name =
                typeof id === 'string' ? state.toolNames[id] : undefined
              if (
                result['type'] !== 'tool_result' ||
                result['is_error'] === true ||
                (name !== 'TodoWrite' && name !== 'ExitPlanMode')
              )
                continue
              const body = message['tool_use_result'] as JsonValue
              const helper =
                typeof id === 'string' ? (state.attribution[id] ?? null) : null
              const steps =
                name === 'TodoWrite' ? todosSnapshot(body) : undefined
              const text =
                name === 'ExitPlanMode' ? proseSnapshot(body) : undefined
              if (steps !== undefined || text !== undefined)
                out.push({
                  type: 'event',
                  key: sourceKey({
                    anchor,
                    kind: 'plan',
                    vendorId: String(id),
                    ordinal: index
                  }),
                  event: {
                    type: 'plan',
                    state: 'snapshot',
                    role: name === 'TodoWrite' ? 'todos' : 'prose',
                    turnId: turn,
                    planId:
                      name === 'TodoWrite'
                        ? PlanId.todos(state.sessionId, helper)
                        : PlanId.prose(state.sessionId, helper),
                    ...(helper === null ? {} : { helperId: helper }),
                    ...(steps === undefined ? {} : { steps }),
                    ...(text === undefined ? {} : { text })
                  }
                })
            }
          } else if (type === 'result') {
            state.reportedErrorResult =
              message['is_error'] === true ||
              (typeof message['subtype'] === 'string' &&
                message['subtype'].startsWith('error_'))
            if (state.turn === null && parentHelper === null) {
              state.wakePending = false
              state.wakeModel = null
            }
            if (turn !== null) {
              const segment = ClaudeUsage.ofTurn(message['usage'])
              if (segment.kind !== 'gap') {
                const model = beforePrompt ? state.wakeModel : state.usageModel
                const estimate =
                  model === null
                    ? null
                    : estimateCostUsd({
                        prices: claudePrices.rows,
                        model,
                        tokens: segment.tokens
                      })
                const limit = ClaudeUsage.contextWindow(
                  message['modelUsage'] as SDKResultMessage['modelUsage'],
                  model
                )
                out.push({
                  type: 'event',
                  key: sourceKey({ anchor, kind: 'usage', vendorId: turn }),
                  event: {
                    type: 'usage',
                    turnId: turn,
                    model,
                    tokens: segment.tokens,
                    cost:
                      estimate === null ||
                      !Number.isFinite(estimate) ||
                      estimate < 0
                        ? null
                        : { usd: estimate, source: 'estimate' },
                    context: {
                      used:
                        segment.context.kind === 'known'
                          ? segment.context.used
                          : null,
                      limit
                    }
                  }
                })
              }
            }
            if (
              beforePrompt &&
              !state.interrupted &&
              state.interruptReason === null &&
              message['startup_failure_reason'] !== 'resume_target_not_found'
            ) {
              if (state.reportedErrorResult) {
                const errors = Array.isArray(message['errors'])
                  ? message['errors']
                      .filter(
                        (item): item is string => typeof item === 'string'
                      )
                      .join('\n')
                  : ''
                const text =
                  errors ||
                  (typeof message['result'] === 'string'
                    ? message['result']
                    : '')
                if (text)
                  out.push({
                    type: 'event',
                    key: sourceKey({ anchor, kind: 'error' }),
                    event: { type: 'error', message: text, retrying: false }
                  })
              }
              state.wakePending = false
              state.wakeModel = null
              continue
            }
            if (
              state.resume !== null &&
              message['startup_failure_reason'] === 'resume_target_not_found'
            ) {
              const zeroTurns =
                message['num_turns'] === 0 && !state.resumeConfirmed
              const rejected = stamps.filter(
                (id): id is string =>
                  typeof id === 'string' && state.promptStarts[id] === false
              )
              const safePrompt = zeroTurns
                ? state.turn
                : !state.resumeConfirmed &&
                    message['num_turns'] === undefined &&
                    stamps.length === 1 &&
                    rejected.length === 1
                  ? rejected[0]
                  : null
              state.resumeMissing = true
              const reason = Array.isArray(message['errors'])
                ? message['errors']
                    .filter((item): item is string => typeof item === 'string')
                    .join('\n')
                : ''
              out.push({
                type: 'resume-status',
                status: 'missing',
                failure: ClaudeFailure.refusal(
                  'resume_target_not_found',
                  message,
                  {
                    kind: 'conversation-missing',
                    vendorCode: 'resume_target_not_found',
                    message:
                      reason || 'Claude could not find the saved conversation.',
                    sessionId: state.sessionId
                  }
                ),
                ...(safePrompt == null ? {} : { promptNotStarted: safePrompt })
              })
            }
            if (turn !== null && entry.kind === 'bytes') {
              const normalizedResult = {
                ...message,
                subtype:
                  typeof message['subtype'] === 'string'
                    ? message['subtype']
                    : message['is_error']
                      ? 'error_during_execution'
                      : 'success',
                result:
                  typeof message['result'] === 'string'
                    ? message['result']
                    : '',
                errors: Array.isArray(message['errors'])
                  ? message['errors'].filter(
                      (item): item is string => typeof item === 'string'
                    )
                  : []
              } as unknown as SDKResultMessage
              const failed = resultFailed(normalizedResult)
              const outcome =
                state.cut !== null ||
                (failed && state.interruptReason === 'stop')
                  ? 'stopped'
                  : failed && state.interrupted
                    ? 'interrupted'
                    : failed
                      ? 'failed'
                      : 'completed'
              const turnFailure =
                outcome === 'failed'
                  ? ClaudeFailure.result(
                      normalizedResult,
                      state.assistantEvidence,
                      {
                        generation: state.generation,
                        stamps: stamps.filter(
                          (stamp): stamp is string => typeof stamp === 'string'
                        )
                      },
                      state.lastLimit,
                      {
                        raw: captureThrownError(message),
                        fallback: resultText(normalizedResult),
                        sessionId: state.sessionId,
                        turnId: turn
                      }
                    )
                  : undefined
              // A task's wake, which Claude names only on the turn's result.
              const origin = object(message['origin'])
              const runId = origin['runId']
              const cause: TurnCause | undefined =
                turn.startsWith('vendor/') &&
                !state.turnCause &&
                origin['kind'] === 'task-notification'
                  ? (() => {
                      const workId =
                        typeof runId === 'string'
                          ? state.work.runs?.[runId]
                          : undefined
                      if (workId === undefined)
                        return { what: 'other' as const }
                      if (typeof runId === 'string')
                        delete state.work.runs?.[runId]
                      return { what: 'task-done' as const, workId }
                    })()
                  : undefined
              endTurn(turn, outcome, turnFailure, cause)
            }
          }
        }
      } catch {
        unreadable()
      }
    }
    state.recentTurns = turnsBegun()
    return { state, out }
  }
})
