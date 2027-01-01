import { randomUUID } from 'node:crypto'
import { noSavedConversation } from '../../conversation/history.js'
import type { Failure, JsonValue, SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import type { BeforeResume } from '../../providers/contract.js'
import { endedOrWait } from '../agent/ended-or-wait.js'
import {
  ephemeralResumeRefusal,
  missingResume
} from '../agent/missing-resume.js'
import {
  definitionFor,
  launchProvider,
  workingFolder
} from '../agent/start-input.js'
import { requestHoldsSession } from '../commands.js'
import { type AgentResult, failure } from '../failed.js'
import { DurableSessionStore, type RestartPlan } from '../session-store.js'
import {
  type CatchUpScope,
  describeCatchUp,
  withCatchUpScope
} from '../startup-phases.js'
import { slowWork } from '../store-work.js'
import type { ChangeContext } from './context.js'
import type { Exclusive } from './exclusively.js'
import { pendingHandoffRestart } from './handoff-restart.js'
import type { LaunchAgent } from './launch-agent.js'
import type { TakeAway } from './take-away.js'

export type RestartInput = {
  sessionId: SessionId
  force?: boolean
  requireResume?: boolean
  missingHandoffTarget?: Failure
  retryUnstartedPrompt?: string
  /** A goal call to start the agent with, when its provider takes one. */
  beforeResume?: BeforeResume
}

/** Restart one agent while preserving its conversation. */
export const createRestart = ({
  context,
  change,
  takeAway,
  launchAgent
}: {
  context: Pick<
    ChangeContext,
    | 'files'
    | 'hooks'
    | 'hooks'
    | 'lifecycle'
    | 'nodeBinary'
    | 'providerFor'
    | 'roster'
    | 'runner'
    | 'socketRoot'
  >
  change: Exclusive
  takeAway: TakeAway
  launchAgent: LaunchAgent
}) => {
  const { files, hooks, lifecycle, roster, providerFor, runner } = context
  const openOptions = hooks.report === undefined ? undefined : { measure: true }
  const { run } = runner
  function restartAgent(input: RestartInput): Promise<AgentResult> {
    return change(input.sessionId, async root => {
      if (lifecycle.phase() !== 'attaching')
        await slowWork(hooks.report, 'prepareHistory', input.sessionId, () =>
          files.prepareHistory(input.sessionId, lifecycle.hostSignal())
        )
      const index = DurableSessionStore.open<JsonValue>(root, openOptions)
      const promotion = index.promotion()
      const directory = files.active(input.sessionId)
      index.close()
      const store = DurableSessionStore.open<JsonValue>(directory, openOptions)
      let running = false
      let restarted = false
      try {
        const restart = pendingHandoffRestart(
          files,
          store,
          input.missingHandoffTarget !== undefined
        )
        if ('refused' in restart) return restart
        const freshHandoff = restart.fresh
        const state = store.state()
        if (input.missingHandoffTarget !== undefined && !freshHandoff)
          return { refused: input.missingHandoffTarget, resumeMissing: true }

        const live = roster.get(input.sessionId)
        const provider = providerFor(store.definition.providerId)
        const ephemeral = ephemeralResumeRefusal(
          provider,
          freshHandoff ? undefined : state.resume,
          live?.ready === true && missingResume(live) === undefined
        )
        if (ephemeral !== undefined) return { refused: ephemeral }
        if (
          !input.force &&
          !state.stopped &&
          (state.activeTurnId !== null ||
            requestHoldsSession(live?.requests.values()) ||
            live?.tools.any() === true)
        )
          return {
            refused: failure(
              'session-busy',
              'The session still has a running turn or open request.'
            ).failure
          }
        const summary = store.historySummary()
        if (
          input.requireResume
            ? state.resume === undefined || freshHandoff
            : state.resume === undefined &&
              !freshHandoff &&
              (summary.hasUserMessages === true ||
                promotion?.hasUserMessages === true)
        )
          return {
            refused: failure('resume-target-missing', noSavedConversation)
              .failure,
            resumeMissing: true
          }
        if (provider === undefined)
          return {
            refused: failure(
              'provider-unavailable',
              'No registered provider for this session.',
              {
                kind: 'invalid-request',
                provider: store.definition.providerId,
                sessionId: input.sessionId
              }
            ).failure
          }
        const { declaredTools } = store.definition
        const settings = summary.settings ?? store.definition.settings
        const to = randomUUID() as Incarnation
        const next = definitionFor(
          provider,
          input.sessionId,
          to,
          settings,
          declaredTools
        )
        const boundary = state.settled.at(-1)
        // Taken only where there is a conversation to resume.
        const beforeResume =
          input.beforeResume !== undefined &&
          !freshHandoff &&
          state.resume !== undefined &&
          provider.agent.beforeResume?.includes(
            input.beforeResume.command.type
          ) === true
            ? input.beforeResume
            : undefined
        let plan: RestartPlan = {
          from: store.definition.incarnation,
          to,
          ...(freshHandoff || state.resume === undefined
            ? {}
            : { resume: state.resume }),
          body:
            boundary === undefined
              ? (state.resumeBase?.body ?? null)
              : boundary.body,
          bodyVersion:
            boundary?.bodyVersion ?? state.resumeBase?.bodyVersion ?? null,
          ...(input.retryUnstartedPrompt === undefined
            ? {}
            : { retryUnstartedPrompt: input.retryUnstartedPrompt }),
          ...(beforeResume === undefined ? {} : { beforeResume }),
          step: 'planned'
        }
        let body = freshHandoff
          ? null
          : plan.bodyVersion === null
            ? plan.body
            : provider.agent.turnEnd.migrate({
                fromVersion: plan.bodyVersion,
                body: plan.body
              })
        if (typeof body === 'object' && body !== null && 'refused' in body) {
          if (!state.stopped || plan.resume === undefined)
            return { refused: body.refused as Failure }
          context.hooks.report?.({
            message: `Resuming session "${input.sessionId}" without its saved turn body: ${(body.refused as Failure).message}`,
            sessionId: input.sessionId,
            provider: provider.id,
            error: body.refused
          })
          body = null
          plan = { ...plan, body: null, bodyVersion: null }
        }
        const signal = lifecycle.signal()
        const launch = await lifecycle.duringWork(
          () =>
            launchProvider(provider, {
              socketRoot: context.socketRoot,
              nodeBinary: context.nodeBinary,
              ...(plan.resume === undefined
                ? { mode: 'new' }
                : {
                    mode: 'resume',
                    resume: plan.resume,
                    body,
                    ...(beforeResume === undefined ? {} : { beforeResume })
                  }),
              sessionId: input.sessionId,
              incarnation: to,
              settings,
              tools: declaredTools,
              folder: workingFolder(settings)
            }),
          signal
        )
        store.saveRestart(plan)
        await takeAway(directory, input.sessionId)
        signal.throwIfAborted()
        plan = { ...plan, step: 'old-stopped' }
        store.beginIncarnation(next, plan, lifecycle.epoch())
        const keeper = await launchAgent({
          directory,
          store,
          spec: launch,
          provider
        })
        store.saveRestart({ ...plan, step: 'new-spawned' })
        // The pump owns the store and client from here, including on run refusal.
        running = true
        // Measured only for a reported run, and kept by that run alone.
        const catchUp: CatchUpScope | undefined =
          hooks.report === undefined ? undefined : {}
        const result = await slowWork(
          hooks.report,
          'run-ready',
          input.sessionId,
          () => withCatchUpScope(catchUp, () => run(store, keeper, provider)),
          undefined,
          catchUp === undefined
            ? undefined
            : (began, ended) => describeCatchUp(catchUp, began, ended)
        )
        if (result !== null) return { refused: result.failure }
        const newLive = roster.get(input.sessionId)!
        for (;;) {
          const observed = newLive.progress
          const resumed = store.state()
          if (
            plan.resume === undefined ||
            resumed.restart === undefined ||
            resumed.resumeStatus === 'pending-first-turn'
          ) {
            restarted = true
            return beforeResume === undefined
              ? { ok: true }
              : { ok: true, startedWith: beforeResume.commandId }
          }
          const missing = missingResume(newLive)
          if (missing !== undefined)
            return {
              refused: missing,
              ...(missing.kind === 'conversation-missing'
                ? { resumeMissing: true }
                : {})
            }
          const ended = await endedOrWait(newLive, observed, lifecycle.signal())
          if (ended !== 'waiting')
            return {
              refused:
                ended?.failure ??
                failure(
                  'keeper-exited',
                  'The agent exited before confirming resume.',
                  {
                    kind: 'provider-unavailable',
                    provider: provider.id,
                    sessionId: input.sessionId
                  }
                ).failure
            }
        }
      } finally {
        if (!running) store.close()
        else if (!restarted && !lifecycle.attachSignal()?.aborted)
          await takeAway(directory, input.sessionId)
      }
    })
  }

  return restartAgent
}
export type Restart = ReturnType<typeof createRestart>
