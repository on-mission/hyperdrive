import { randomUUID } from 'node:crypto'
import type { Settings } from '../catalogue.js'
import { toolApprovalCallback } from './approval.js'
import {
  ensureLocalCatalogCoversModel,
  localModelRows
} from './local-model-catalog.js'
import { toSdkSelection } from './model-id.js'
import type {
  CursorPermissionLevel,
  CursorSdkModelSelection
} from './model-selection.js'
import type { CursorSdkModule } from './sdk-install.js'
import {
  type CursorWorkerCallbackFrame,
  createCursorWorkerCallbacks
} from './worker-callbacks.js'
import { cursorWorkerError } from './worker-errors.js'

type HostTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

const json = (value: unknown): unknown => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const items = value.map(json)
    return items.every(item => item !== undefined) ? items : undefined
  }
  if (typeof value !== 'object') return undefined
  const entries = Object.entries(value).map(([key, item]) => [key, json(item)])
  return entries.every(([, item]) => item !== undefined)
    ? Object.fromEntries(entries)
    : undefined
}

type CursorRun = {
  steer?: (text: string) => Promise<unknown>
  cancel: () => Promise<void>
  wait: () => Promise<{ status?: string; error?: unknown; result?: unknown }>
  stream?: () => AsyncIterable<{
    type?: string
    status?: string
    fallback?: boolean
  }>
}

type CursorAgent = {
  agentId: string
  close: () => void
  send: (
    text:
      | string
      | { text: string; images: { data: string; mimeType: string }[] },
    options: unknown
  ) => Promise<CursorRun>
  /** SDK 1.6.1: summarize the conversation now, as a run. Throws while a run is active. */
  summarize?: () => Promise<CursorRun>
  /** SDK 1.6.1: carry on the interrupted turn from its last saved step. */
  resumeTurn?: (options: unknown) => Promise<CursorRun>
  getUsage: () => Promise<{
    runs?: { runId?: string; cost?: { chargedCents?: number } }[]
    cost?: { chargedCents?: number }
  }>
}

export const acceptEditsRequiresSdkMessage =
  'Auto-accept edits requires Cursor SDK 1.6.1. Install the update from Hyper setup.'

// The SDK loads no settings unless told. "all" is what the person's own Cursor
// loads: user, project, team, enterprise and plugin layers, with their rules,
// skills, AGENTS.md, hooks and MCP servers.
export const defaultSettingSources = ['all'] as const

export const startCursorSdkWorker = (input: {
  sdk: CursorSdkModule
  send: (frame: unknown) => void
  toolApproval?: boolean
}) => {
  const { sdk, send } = input
  const toolApproval = input.toolApproval === true
  const agents = new Map<string, CursorAgent>()
  const runs = new Map<string, CursorRun>()
  const callbacks = createCursorWorkerCallbacks(frame =>
    send(frame as CursorWorkerCallbackFrame)
  )
  const usageTotals = new Map<string, number>()
  const seenRuns = new Map<string, Set<string>>()
  const pendingCancel = new Set<string>()
  const pendingSteers = new Map<
    string,
    Array<{ text: string; commandId: string }>
  >()
  const promptPending = new Set<string>()

  const toolApprovalHandler = async (
    request: unknown,
    context: { signal: AbortSignal }
  ) => {
    const id = randomUUID()
    const raw = await callbacks.call(
      id,
      toolApprovalCallback,
      request,
      context.signal
    )
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const record = raw as {
        kind?: string
        reason?: string
        interrupt?: boolean
      }
      if (record.kind === 'approved') return { kind: 'approved' as const }
      if (record.kind === 'rejected' && typeof record.reason === 'string')
        return {
          kind: 'rejected' as const,
          reason: record.reason,
          ...(record.interrupt === true ? { interrupt: true } : {})
        }
    }
    return {
      kind: 'rejected' as const,
      reason: 'Invalid tool approval response.'
    }
  }

  const localOptions = (cwd: string, permission: CursorPermissionLevel) => ({
    cwd,
    sandboxOptions: { enabled: false },
    ...(permission === 'accept-edits'
      ? { onToolApproval: toolApprovalHandler }
      : {})
  })

  const applySteerOutcome = (commandId: string, result: unknown): void => {
    if (result === 'revert_to_followup') {
      send({ kind: 'steer-result', commandId, outcome: 'missed' })
      return
    }
    if (result === 'complete_delivered') {
      send({ kind: 'steer-result', commandId, outcome: 'accepted' })
      return
    }
    send({
      kind: 'steer-unknown',
      commandId,
      error: {
        message: 'Cursor did not report whether the steer was delivered.',
        raw: result
      }
    })
  }

  const missQueuedSteers = (sessionKey: string): void => {
    const queued = pendingSteers.get(sessionKey)
    if (queued === undefined) return
    pendingSteers.delete(sessionKey)
    for (const { commandId } of queued)
      applySteerOutcome(commandId, 'revert_to_followup')
  }

  const deliverSteer = async (
    run: CursorRun,
    text: string,
    commandId: string
  ): Promise<void> => {
    try {
      const result =
        run.steer === undefined ? 'revert_to_followup' : await run.steer(text)
      applySteerOutcome(commandId, result)
    } catch (error) {
      send({
        kind: 'steer-unknown',
        commandId,
        error: cursorWorkerError(sdk, error)
      })
    }
  }

  const flushQueuedSteers = (sessionKey: string, run: CursorRun): void => {
    const queued = pendingSteers.get(sessionKey)
    if (queued === undefined) return
    pendingSteers.delete(sessionKey)
    for (const item of queued) void deliverSteer(run, item.text, item.commandId)
  }

  const resolveModel = (input: {
    modelId: string
    effort?: string | boolean | undefined
    model?: CursorSdkModelSelection | undefined
  }): CursorSdkModelSelection => {
    if (input.model !== undefined) return input.model
    const row = localModelRows().find(item => item.id === input.modelId)
    if (row === undefined)
      return {
        id: input.modelId,
        ...(input.effort === undefined
          ? {}
          : { params: [{ id: 'reasoning_effort', value: input.effort }] })
      }
    const settings: Settings = { permission: 'full' }
    if (input.effort !== undefined) settings['effort'] = input.effort
    return toSdkSelection(row, settings)
  }

  const costOf = async (agent: CursorAgent, key: string) => {
    try {
      const usage = await agent.getUsage()
      const seen = seenRuns.get(key) ?? new Set()
      const fresh = Array.isArray(usage?.runs)
        ? usage.runs.filter(
            (run: { runId?: string }) =>
              typeof run?.runId === 'string' && !seen.has(run.runId)
          )
        : []
      for (const run of fresh)
        if (typeof run.runId === 'string') seen.add(run.runId)
      seenRuns.set(key, seen)
      const perTurn =
        fresh.length === 1 ? fresh[0]?.cost?.chargedCents : undefined
      const total = usage?.cost?.chargedCents
      const previous = usageTotals.get(key)
      if (typeof total === 'number' && Number.isFinite(total))
        usageTotals.set(key, total)
      const cents =
        typeof perTurn === 'number'
          ? perTurn
          : typeof total === 'number' && typeof previous === 'number'
            ? total - previous
            : undefined
      return typeof cents === 'number' && Number.isFinite(cents) && cents >= 0
        ? cents / 100
        : null
    } catch {
      return null
    }
  }

  type OpenInput = {
    sessionKey: string
    cwd: string
    modelId: string
    harnessOptions?: Record<string, unknown>
    model?: CursorSdkModelSelection | undefined
    effort?: string | boolean | undefined
    mcpServers?: Record<string, unknown>
    vendorSessionId?: string
    permission?: CursorPermissionLevel
    hostServer?: {
      name: string
      command: string
      args: string[]
      env: Record<string, string>
    }
    harness?: string
  }
  /** Each session's open, and the 'harness' tools its agent was opened with. */
  const opens = new Map<
    string,
    { input: OpenInput; harness: string | undefined }
  >()
  const agentOptions = (input: OpenInput, harness: string | undefined) => {
    const native = input.harnessOptions ?? {}
    const local = native['local']
    // 'harness' host tools come from Hyper's own MCP server, so the SDK
    // asks for them as for any MCP tool. Custom tools never ask.
    const mcpServers =
      harness !== undefined && input.hostServer !== undefined
        ? {
            ...input.mcpServers,
            [input.hostServer.name]: {
              type: 'stdio',
              command: input.hostServer.command,
              args: input.hostServer.args,
              env: input.hostServer.env
            }
          }
        : input.mcpServers
    return {
      ...native,
      model: { id: input.modelId },
      ...(mcpServers ? { mcpServers } : {}),
      local: {
        settingSources: defaultSettingSources,
        ...(local !== null && typeof local === 'object' && !Array.isArray(local)
          ? local
          : {}),
        ...localOptions(input.cwd, input.permission ?? 'full')
      }
    }
  }
  /**
   * The SDK lists an MCP server's tools once per agent and ignores a
   * changed list, so a changed set of 'harness' tools opens the agent again.
   */
  const withHarness = async (
    sessionKey: string,
    agent: CursorAgent,
    harness: string | undefined
  ): Promise<CursorAgent> => {
    const opened = opens.get(sessionKey)
    if (opened === undefined || opened.harness === harness) return agent
    agent.close()
    const next = (await sdk.Agent.resume(
      agent.agentId,
      agentOptions(opened.input, harness)
    )) as CursorAgent
    agents.set(sessionKey, next)
    opens.set(sessionKey, { input: opened.input, harness })
    return next
  }

  const customTools = (
    sessionKey: string,
    tools: HostTool[],
    commandId?: string
  ): Record<string, unknown> =>
    Object.fromEntries(
      tools.map(tool => [
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.inputSchema,
          execute: (
            toolInput: unknown,
            context: { sessionId?: string; toolCallId?: string }
          ) =>
            callbacks
              .call(
                randomUUID(),
                'host-tool',
                {
                  tool: tool.name,
                  input: json(toolInput),
                  ...(commandId === undefined ? {} : { commandId }),
                  callingSessionId: context?.sessionId,
                  toolCallId: context?.toolCallId
                },
                new AbortController().signal
              )
              .then(result => {
                const value = result as {
                  content?: (
                    | { type: 'text'; text: string }
                    | { type: 'image'; data: string; mimeType: string }
                  )[]
                  isError?: boolean
                }
                return {
                  content: value.content ?? [
                    { type: 'text' as const, text: '' }
                  ],
                  isError: value.isError === true
                }
              })
              .catch((error: unknown) => ({
                content: [
                  {
                    type: 'text' as const,
                    text: error instanceof Error ? error.message : String(error)
                  }
                ],
                isError: true
              }))
        }
      ])
    )

  return {
    beginPrompt(sessionKey: string) {
      promptPending.add(sessionKey)
    },
    async open(input: OpenInput) {
      try {
        const permission = input.permission ?? 'full'
        if (permission === 'accept-edits' && !toolApproval)
          throw new Error(acceptEditsRequiresSdkMessage)
        const options = agentOptions(input, input.harness)
        const agent = (await (input.vendorSessionId === undefined
          ? sdk.Agent.create(options)
          : sdk.Agent.resume(input.vendorSessionId, options))) as CursorAgent
        agents.set(input.sessionKey, agent)
        opens.set(input.sessionKey, { input, harness: input.harness })
        await costOf(agent, input.sessionKey)
        send({ kind: 'opened', agentId: agent.agentId })
      } catch (cause) {
        if (
          input.vendorSessionId !== undefined &&
          (cause as { code?: string } | null)?.code === 'agent_not_found'
        ) {
          const message = (cause as { message?: unknown }).message
          send({
            kind: 'resume-status',
            status: 'missing',
            code: 'agent_not_found',
            error: cursorWorkerError(sdk, cause),
            ...(typeof message === 'string' && message.length > 0
              ? { message }
              : {})
          })
          return
        }
        throw cause
      }
    },
    async sendTurn(input: {
      sessionKey: string
      commandId?: string
      text: string
      modelId: string
      model?: CursorSdkModelSelection | undefined
      effort?: string | boolean | undefined
      hostTools: HostTool[]
      /** The 'harness' tools for this turn, as one key. */
      harness?: string
      images?: { data: string; mimeType: string }[]
      /** Carry on the interrupted turn; `text` is not sent. */
      resume?: true
    }) {
      const sessionKey = input.sessionKey
      // A continued turn exists once the SDK accepts it. Until then nothing
      // has started, and whatever goes wrong is the answer to the continue.
      let accepted = input.resume !== true
      const accept = () => {
        if (accepted) return
        accepted = true
        send({ kind: 'continue-started', commandId: input.commandId })
      }
      const refuseContinue = (error: unknown) =>
        send({
          kind: 'continue-refused',
          commandId: input.commandId,
          error
        })
      const opened = agents.get(input.sessionKey)
      if (opened === undefined) {
        const missing = new Error('Session missing')
        if (accepted) throw missing
        promptPending.delete(sessionKey)
        refuseContinue(cursorWorkerError(sdk, missing))
        return
      }
      const finishTurn = (
        status: string,
        error: unknown | null,
        result?: unknown
      ) => {
        send({
          kind: 'turn-finished',
          status,
          error: error === null ? null : cursorWorkerError(sdk, error),
          ...(result === undefined ? {} : { result })
        })
      }
      try {
        // A continue carries on the open run's agent; a changed set of
        // 'harness' tools applies from the next message.
        const agent =
          input.resume === true
            ? opened
            : await withHarness(sessionKey, opened, input.harness)
        ensureLocalCatalogCoversModel(input.model?.id ?? input.modelId)
        if (pendingCancel.has(sessionKey)) {
          pendingCancel.delete(sessionKey)
          missQueuedSteers(sessionKey)
          if (!accepted)
            refuseContinue({
              message: 'The turn was stopped before it continued.'
            })
          else finishTurn('cancelled', null, { status: 'cancelled' })
          return
        }
        const model = resolveModel(input)
        const turn: { usage?: unknown; endedFromSdk?: boolean } = {}
        const start = async (options: unknown): Promise<CursorRun> => {
          if (!input.resume)
            return agent.send(
              input.images === undefined
                ? input.text
                : { text: input.text, images: input.images },
              options
            )
          if (agent.resumeTurn === undefined)
            throw new Error('This Cursor SDK cannot continue a turn.')
          const resumed = await agent.resumeTurn(options)
          accept()
          return resumed
        }
        const run = await start({
          model,
          local: {
            customTools: customTools(
              sessionKey,
              input.hostTools,
              input.commandId
            ) as never
          },
          onDelta: (onDelta: { update?: { type?: string } }) => {
            accept()
            if (onDelta.update?.type === 'turn-ended') {
              turn.usage = onDelta.update
              turn.endedFromSdk = true
            }
            send({
              kind: 'delta',
              onDelta,
              ...(input.commandId === undefined
                ? {}
                : { commandId: input.commandId })
            })
          }
        })
        runs.set(sessionKey, run)
        try {
          if (pendingCancel.has(sessionKey)) {
            pendingCancel.delete(sessionKey)
            missQueuedSteers(sessionKey)
            await run.cancel()
          } else flushQueuedSteers(sessionKey, run)
          const result = await run.wait()
          const cost = await costOf(agent, sessionKey)
          if (turn.endedFromSdk === true) {
            const usage =
              typeof turn.usage === 'object' && turn.usage !== null
                ? (turn.usage as { cost?: number })
                : null
            if (cost !== null && usage?.cost === undefined)
              send({ kind: 'turn-usage-cost', cost })
          } else {
            if (turn.usage !== undefined)
              send({
                kind: 'delta',
                onDelta: {
                  update: {
                    type: 'turn-ended',
                    ...(typeof turn.usage === 'object' && turn.usage !== null
                      ? turn.usage
                      : {})
                  }
                }
              })
            if (cost !== null) send({ kind: 'turn-usage-cost', cost })
          }
          finishTurn(
            typeof (result as { status?: string }).status === 'string'
              ? (result as { status: string }).status
              : 'error',
            (result as { error?: unknown }).error ?? null,
            result
          )
        } finally {
          runs.delete(sessionKey)
        }
      } catch (cause) {
        runs.delete(sessionKey)
        missQueuedSteers(sessionKey)
        if (accepted) finishTurn('error', cause)
        else refuseContinue(cursorWorkerError(sdk, cause))
      } finally {
        pendingCancel.delete(sessionKey)
        promptPending.delete(sessionKey)
      }
    },
    /**
     * The SDK's own summarize(), as a run. It throws while another run is
     * active: that refusal goes back as the SDK gave it.
     */
    async summarize(input: { sessionKey: string; commandId: string }) {
      const { sessionKey, commandId } = input
      const agent = agents.get(sessionKey)
      let run: CursorRun
      try {
        // Every way of not starting is answered as a refusal, so the
        // request never stays pending.
        if (agent === undefined) throw new Error('Session missing')
        if (agent.summarize === undefined)
          throw new Error('This Cursor SDK has no summarize().')
        run = await agent.summarize()
      } catch (cause) {
        send({
          kind: 'summarize-refused',
          commandId,
          busy: (cause as { name?: unknown } | null)?.name === 'AgentBusyError',
          message: cause instanceof Error ? cause.message : String(cause),
          error: cursorWorkerError(sdk, cause)
        })
        return
      }
      send({ kind: 'summarize-started', commandId })
      runs.set(sessionKey, run)
      const finish = (
        status: string,
        error: unknown | null,
        result?: unknown
      ) =>
        send({
          kind: 'turn-finished',
          status,
          error: error === null ? null : cursorWorkerError(sdk, error),
          ...(result === undefined ? {} : { result })
        })
      const delta = (update: Record<string, unknown>) =>
        send({
          kind: 'delta',
          onDelta: { update: { ...update, requested: true } },
          commandId
        })
      // A start that was reported always gets its end.
      let open = false
      try {
        // The run's messages say when it starts and how it ends; its result
        // holds the summary, so the end is reported after it.
        const seen: { failed?: true; fallback?: true } = {}
        const watching = (async () => {
          for await (const message of run.stream?.() ?? []) {
            if (message.type !== 'summary') continue
            if (message.status === 'running') {
              open = true
              delta({ type: 'summary-started' })
            }
            if (message.status === 'error') seen.failed = true
            if (message.fallback === true) seen.fallback = true
          }
        })().catch(() => {})
        const result = await run.wait()
        await watching
        const cancelled = result.status === 'cancelled'
        const failed =
          !cancelled && (seen.failed === true || result.status !== 'finished')
        open = false
        delta({
          type: 'summary-completed',
          ...(failed ? { failed: true } : {}),
          ...(cancelled ? { cancelled: true } : {}),
          ...(seen.fallback === true ? { fallback: true } : {}),
          ...(typeof result.result === 'string'
            ? { summary: result.result }
            : {})
        })
        const cost = await costOf(agent, sessionKey)
        if (cost !== null) send({ kind: 'turn-usage-cost', cost })
        finish(
          typeof result.status === 'string' ? result.status : 'error',
          result.error ?? null,
          result
        )
      } catch (cause) {
        if (open) delta({ type: 'summary-completed', failed: true })
        finish('error', cause)
      } finally {
        runs.delete(sessionKey)
      }
    },
    async steer(sessionKey: string, text: string, commandId: string) {
      const run = runs.get(sessionKey)
      if (run === undefined) {
        if (promptPending.has(sessionKey)) {
          const queued = pendingSteers.get(sessionKey) ?? []
          queued.push({ text, commandId })
          pendingSteers.set(sessionKey, queued)
          return
        }
        applySteerOutcome(commandId, 'revert_to_followup')
        return
      }
      if (run.steer === undefined) {
        applySteerOutcome(commandId, 'revert_to_followup')
        return
      }
      await deliverSteer(run, text, commandId)
    },
    async cancel(sessionKey?: string) {
      if (sessionKey === undefined) return
      const run = runs.get(sessionKey)
      if (run !== undefined) {
        missQueuedSteers(sessionKey)
        await run.cancel()
        return
      }
      if (promptPending.has(sessionKey)) pendingCancel.add(sessionKey)
    },
    toolResult(
      id: string,
      text: string,
      failed: boolean,
      images: readonly { data: string; mediaType: string }[] = []
    ) {
      callbacks.answer({
        kind: 'callback-result',
        id,
        result: {
          content: [
            { type: 'text', text },
            ...images.map(image => ({
              type: 'image' as const,
              data: image.data,
              mimeType: image.mediaType
            }))
          ],
          isError: failed
        }
      })
    },
    answerCallback(
      frame: Extract<
        CursorWorkerCallbackFrame,
        { kind: 'callback-result' | 'callback-error' }
      >
    ): boolean {
      return callbacks.answer(frame)
    },
    /** Cancels every run, so the commands they started end with them. */
    async endWork() {
      // A prompt the SDK has not yet turned into a run is cancelled as it becomes one.
      for (const sessionKey of promptPending)
        if (!runs.has(sessionKey)) pendingCancel.add(sessionKey)
      await Promise.allSettled([...runs.values()].map(run => run.cancel()))
    },
    async close() {
      callbacks.close()
      await Promise.allSettled([...runs.values()].map(run => run.cancel()))
      for (const agent of agents.values()) agent.close()
      agents.clear()
      runs.clear()
      pendingCancel.clear()
      pendingSteers.clear()
      promptPending.clear()
      await sdk.Agent.disposeLocalStores()
    }
  }
}
