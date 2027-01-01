import { randomUUID } from 'node:crypto'
import {
  conversationChangedSince,
  noSavedConversation
} from '../../conversation/history.js'
import type { Failure, JsonValue, SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import {
  ephemeralResumeRefusal,
  missingResume
} from '../agent/missing-resume.js'
import { definitionFor, forkSupportFor } from '../agent/start-input.js'
import { requestHoldsSession } from '../commands.js'
import { failure } from '../failed.js'
import { loadLegacyHandoff } from '../files/pending-handoff.js'
import {
  DurableSessionStore,
  type ReplaceConversationInput,
  type ReplacementOutcome,
  type ReplacementPlan
} from '../session-store.js'
import type { AbandonReplacement } from './abandon-replacement.js'
import type { CarryOutReplacement } from './carry-out-replacement.js'
import type { ChangeContext } from './context.js'
import type { ChangeDiagnostic } from './diagnostic.js'
import type { Ensure } from './ensure.js'
import { pendingHandoffRestart } from './handoff-restart.js'
import { operationMatches } from './same-operation.js'
import { unchangedSince } from './unchanged.js'

/** Decide, resume or inspect a saved replacement plan. */
export const createReplace = ({
  context,
  ensureAgent,
  carryOut,
  abandonment
}: {
  context: Pick<
    ChangeContext,
    'files' | 'gates' | 'history' | 'lifecycle' | 'providerFor' | 'roster'
  >
  ensureAgent: Ensure
  carryOut: CarryOutReplacement
  abandonment: AbandonReplacement
}) => {
  const { lifecycle, files, history, roster, gates, providerFor } = context
  const { trackReplacement } = carryOut
  const { abandonReplacement } = abandonment
  /** Works out a new agent's plan, or why there can't be one. */
  const planReplacement = (
    input: ReplaceConversationInput,
    index: DurableSessionStore<JsonValue>,
    activeStore: DurableSessionStore<JsonValue>
  ): { plan: ReplacementPlan } | { refused: Failure } => {
    const source = {
      ...activeStore.definition,
      settings:
        activeStore.historySummary().settings ?? activeStore.definition.settings
    }
    const target = input.target ?? source
    const provider = providerFor(target.providerId)
    if (provider === undefined)
      return {
        refused: failure(
          'provider-unavailable',
          'The target provider is unavailable.',
          {
            kind: 'invalid-request',
            provider: target.providerId,
            sessionId: input.sessionId
          }
        ).failure
      }
    const sourceResume = activeStore.state().resume
    const point = input.mode.kind === 'fork' ? input.mode.point : undefined
    const forkSupport = forkSupportFor(provider)
    if (
      point !== undefined &&
      (sourceResume === undefined ||
        provider.id !== source.providerId ||
        (point.kind === 'latest'
          ? !forkSupport?.latest
          : !forkSupport?.throughTurn))
    )
      return {
        refused:
          point !== undefined &&
          (point.kind === 'latest'
            ? !forkSupport.latest
            : !forkSupport.throughTurn)
            ? {
                code: 'fork-unsupported',
                kind: 'unsupported-by-provider',
                capability: 'fork',
                provider: provider.id,
                message: 'This provider cannot fork the requested mode.'
              }
            : failure(
                'fork-unsupported',
                'The requested source fork is unavailable.'
              ).failure
      }
    const fork: ReplacementPlan['fork'] =
      point === undefined
        ? undefined
        : {
            source: sourceResume!,
            point,
            runsIn: forkSupport?.runsIn ?? 'source'
          }
    let resume =
      input.mode.kind === 'resume'
        ? (input.mode.resume ?? sourceResume)
        : undefined
    if (input.mode.kind === 'relaunch') {
      const restart = pendingHandoffRestart(files, activeStore)
      if ('refused' in restart) return restart
      if (!restart.fresh) {
        resume = sourceResume
        if (
          resume === undefined &&
          (activeStore.historySummary().hasUserMessages === true ||
            index.promotion()?.hasUserMessages === true)
        )
          return {
            refused: failure('resume-target-missing', noSavedConversation, {
              sessionId: input.sessionId
            }).failure
          }
      }
    }
    if (input.mode.kind === 'resume' && resume === undefined)
      return {
        refused: failure(
          'resume-unavailable',
          'The source has no saved resume handle.'
        ).failure
      }
    const live = roster.get(input.sessionId)
    const ephemeral = ephemeralResumeRefusal(
      provider,
      resume,
      live?.ready === true &&
        live.store === activeStore &&
        sourceResume?.vendorSessionId === resume?.vendorSessionId &&
        missingResume(live) === undefined
    )
    if (ephemeral !== undefined) return { refused: ephemeral }
    const to = randomUUID() as Incarnation
    const plan: ReplacementPlan = {
      input,
      result: { from: source.incarnation, to, status: 'pending' },
      definition: definitionFor(
        provider,
        input.sessionId,
        to,
        target.settings,
        target.declaredTools
      ),
      ...(resume === undefined ? {} : { resume }),
      ...(fork === undefined ? {} : { fork }),
      step: 'planned'
    }
    return { plan }
  }

  async function replaceConversation(
    { expected: { epoch, ...expected }, ...request }: ReplaceConversationInput,
    diagnostic?: ChangeDiagnostic
  ): Promise<ReplacementOutcome | { refused: Failure }> {
    lifecycle.signal().throwIfAborted()
    let input: ReplaceConversationInput = { ...request, expected }
    const {
      index,
      store: sourceStore,
      close
    } = files.openActive(input.sessionId)
    try {
      const plans = index.replacements()
      const previous = plans.find(
        plan => plan.input.operationId === input.operationId
      )
      if (previous !== undefined)
        return operationMatches(previous.input, input)
          ? previous.refusal === undefined
            ? previous.result
            : { refused: previous.refusal }
          : {
              refused: failure(
                'operation-conflict',
                'Replacement operation ID already has different input.'
              ).failure
            }
      if (
        input.mode.kind === 'fork' &&
        sourceStore.state().resume !== undefined &&
        providerFor(sourceStore.definition.providerId)?.agent.forkRunsIn !==
          'candidate' &&
        roster.get(input.sessionId)?.ready !== true &&
        unchangedSince({
          history,
          sessionId: input.sessionId,
          incarnation: sourceStore.definition.incarnation,
          expected: input.expected
        })
      ) {
        const available = await ensureAgent(input.sessionId)
        if ('refused' in available)
          return { refused: { ...available.refused, code: 'fork-failed' } }
        const current = history.read({
          sessionId: input.sessionId,
          raw: false,
          after: { entry: input.expected.historyRevision, eventIndex: null }
        })
        if (conversationChangedSince(current, input.expected.historyRevision))
          return {
            refused: failure(
              'source-changed',
              'The source conversation changed.'
            ).failure
          }
        input = {
          ...input,
          expected: {
            ...input.expected,
            incarnation: current.definition.incarnation
          }
        }
      }
      const live = roster.get(input.sessionId)
      const activeStore = live?.store ?? sourceStore
      loadLegacyHandoff(files, activeStore)
      const activeTurnId = activeStore.state().activeTurnId
      const rejectedActivePrompt =
        input.mode.kind === 'fresh' &&
        live !== undefined &&
        missingResume(live) !== undefined &&
        activeTurnId !== null &&
        live.store.rejectedTurn(activeTurnId)
      if (
        lifecycle.phase() !== 'live' ||
        gates.isChanging(input.sessionId) ||
        plans.some(
          plan => plan.step !== 'committed' && plan.step !== 'abandoned'
        ) ||
        live?.commands.hasInteractiveWork ||
        requestHoldsSession(live?.requests.values()) ||
        (activeTurnId !== null && !rejectedActivePrompt) ||
        !unchangedSince({
          history,
          sessionId: input.sessionId,
          incarnation: activeStore.definition.incarnation,
          expected: { ...input.expected, epoch }
        })
      )
        return {
          refused: failure(
            'source-changed',
            'The source conversation changed or is busy.'
          ).failure
        }
      const planned = planReplacement(input, index, activeStore)
      if ('refused' in planned) return planned
      const { plan } = planned
      gates.startChange(input.sessionId)
      try {
        index.saveReplacement(plan)
        return await trackReplacement(index, plan, diagnostic)
      } finally {
        gates.endChange(input.sessionId)
      }
    } finally {
      close()
    }
  }

  function getConversationReplacement(input: {
    sessionId: SessionId
    operationId: string
  }): ReplacementPlan | undefined {
    return files.withIndex(input.sessionId, index =>
      index
        .replacements()
        .find(plan => plan.input.operationId === input.operationId)
    )
  }

  async function continueConversationReplacement(
    input: {
      sessionId: SessionId
      operationId: string
    },
    diagnostic?: ChangeDiagnostic
  ): Promise<ReplacementOutcome | { refused: Failure }> {
    if (lifecycle.phase() !== 'live' || gates.isChanging(input.sessionId))
      return {
        refused: failure('session-busy', 'The replacement is busy.').failure
      }
    const root = files.root(input.sessionId)
    const index = DurableSessionStore.open<JsonValue>(root)
    gates.startChange(input.sessionId)
    try {
      const plan = index
        .replacements()
        .find(plan => plan.input.operationId === input.operationId)
      if (plan?.refusal !== undefined) {
        if (plan.step !== 'abandoned') await abandonReplacement(index, plan)
        return { refused: plan.refusal }
      }
      if (plan === undefined || plan.step === 'abandoned')
        return {
          refused: failure(
            'replacement-unavailable',
            'No pending replacement matches the operation.'
          ).failure
        }
      return await trackReplacement(index, plan, diagnostic)
    } finally {
      gates.endChange(input.sessionId)
      index.close()
    }
  }

  return {
    replaceConversation,
    getConversationReplacement,
    continueConversationReplacement
  }
}
