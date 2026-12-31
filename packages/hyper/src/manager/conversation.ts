import { join } from 'node:path'
import { forkWithoutHistory } from '../conversation/fork.js'
import { rejectRetiredTemplate } from '../conversation/handoff.js'
import {
  ask,
  forkSession,
  handoff,
  openSideQuestion,
  planSwitch,
  readConversation,
  restoreTo,
  summarize,
  summarizeRange,
  switchSession
} from '../conversation/index.js'
import { failedSummary, summarizeRequestOf } from '../conversation/summarize.js'
import { readTurns } from '../conversation/turns.js'
import { type HarnessOptions, harnessOptionsSchema } from '../events/json.js'
import type { NamedModel } from '../events/model-name.js'
import type { TurnId } from '../events/turn-id.js'
import type { ProviderId, SessionId } from '../events/values.js'
import { HyperFailure, operationFailure } from '../failure.js'
import {
  type ChangeDiagnostic,
  changeDiagnostic,
  measureChangeAsync
} from '../host/change/diagnostic.js'
import { activeFromOf } from '../host/files/session-history.js'
import type { createKeeperHost } from '../host/host.js'
import type { ConversationTarget } from '../host/session-store.js'
import type { Catalogue, ResolvedSelection } from '../providers/catalogue.js'
import { Catalogue as Selection } from '../providers/catalogue.js'
import { sessionSettings } from './session-settings.js'
import type { SessionManager } from './types.js'

export type ConversationMethods = Pick<
  SessionManager,
  | 'ask'
  | 'forkSession'
  | 'handoff'
  | 'planSwitch'
  | 'readConversation'
  | 'readTurns'
  | 'restoreTo'
  | 'summarize'
  | 'summarizeRange'
  | 'switchSession'
>

export const conversationMethods = (options: {
  host: ReturnType<typeof createKeeperHost>
  directory: string
  catalogue(providerId: string): Promise<Catalogue | undefined>
  checkSettings(
    providerId: string,
    input: {
      model: string
      settings: Readonly<Record<string, string | boolean | null>>
    }
  ): void
  checkHarnessOptions(
    provider: string,
    options: HarnessOptions | undefined,
    sessionId?: string
  ): void
  nameModel(provider: string, model: string): NamedModel
  canDeliverHandoff(provider: string): boolean
  canFork(provider: string): boolean
  canDisableMemory(provider: string): boolean
  validate(sessionId: string): void
  requestTurnIndex?(
    sessionId: SessionId,
    rebuild?: boolean,
    checkpoint?: number,
    forkCut?: TurnId
  ): void
  historyReadActivity?(sessionId: string): () => void
  serialize<T>(sessionId: string, action: () => Promise<T>): Promise<T>
  changed(sessionId: string): void
  report?: (diagnostic: import('./public.js').Diagnostic) => void
  reportRejectedEvent(message: string, entryId: string): void
}): ConversationMethods => {
  const { host } = options
  const readHost = {
    ...host,
    requestForkIndex: (id: SessionId, turn: TurnId) =>
      options.requestTurnIndex?.(id, false, undefined, turn),
    requestTurnIndex: (id: SessionId, rebuild?: boolean, checkpoint?: number) =>
      options.requestTurnIndex?.(id, rebuild, checkpoint)
  }
  /** A host for one read, and where the snapshot that read served stood. */
  const servedRead = (sessionId: string) => {
    let served: ReturnType<typeof host.historySnapshot> | undefined
    const historySnapshot: typeof host.historySnapshot = (...input) => {
      served = host.historySnapshot(...input)
      return served
    }
    return {
      host: { ...readHost, historySnapshot },
      // A read of rows rewritten meanwhile starts again from a new snapshot.
      from: () => {
        const view = served ?? host.historySnapshot(sessionId as SessionId)
        return {
          historyVersion: view.version,
          activeFrom: activeFromOf(view.compactions)
        }
      }
    }
  }
  const operations = {
    catalogue: options.catalogue,
    nameModel: options.nameModel,
    canDeliverHandoff: options.canDeliverHandoff,
    async target(input: {
      source: ConversationTarget
      provider: string
      sessionId?: string | undefined
      harnessOptions?: HarnessOptions | undefined
      selection: ResolvedSelection
    }): Promise<ConversationTarget> {
      const { source, provider, selection } = input
      const sameProvider = provider === source.providerId
      const {
        folder,
        appendSystemPrompt,
        systemPrompt,
        publicMcpServers,
        mcpServers,
        vendorTools
      } = source.settings
      const harnessOptions =
        input.harnessOptions ?? source.settings['harnessOptions']
      const parsedOptions = harnessOptionsSchema.parse(harnessOptions ?? {})
      options.checkHarnessOptions(
        provider,
        harnessOptions === undefined ? undefined : parsedOptions,
        input.sessionId
      )
      const tools =
        vendorTools !== null &&
        typeof vendorTools === 'object' &&
        !Array.isArray(vendorTools)
          ? { ...vendorTools }
          : vendorTools
      if (
        !sameProvider &&
        !options.canDisableMemory(provider) &&
        tools !== null &&
        typeof tools === 'object' &&
        !Array.isArray(tools)
      )
        Reflect.deleteProperty(tools, 'memory')
      if (typeof folder !== 'string')
        throw new HyperFailure(
          'invalid-request',
          'The session has no working folder.'
        )
      return {
        providerId: provider as ProviderId,
        settings: {
          ...(sameProvider ? source.settings : {}),
          ...sessionSettings({
            selection,
            hyper: {
              ...(harnessOptions === undefined
                ? {}
                : { harnessOptions: parsedOptions }),
              folder,
              appendSystemPrompt,
              systemPrompt,
              publicMcpServers,
              mcpServers,
              vendorTools: tools
            }
          })
        },
        declaredTools: source.declaredTools
      }
    }
  }
  const mutating = <T>(
    sessionId: string,
    action: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
    diagnostic?: ChangeDiagnostic
  ): Promise<T> => {
    if (callerSignal === undefined) {
      options.validate(sessionId)
      const admitted = diagnostic?.('serialization')
      return host.duringWork(signal =>
        options.serialize(sessionId, async () => {
          admitted?.()
          signal.throwIfAborted()
          try {
            if (diagnostic === undefined)
              await host.prepareHistory(sessionId as SessionId)
            else
              await measureChangeAsync(diagnostic, 'prepare-history', () =>
                host.prepareHistory(sessionId as SessionId)
              )
            return await host.duringWork(action)
          } finally {
            options.changed(sessionId)
          }
        })
      )
    }
    return (async () => {
      try {
        return await host.duringWork(async signal => {
          const combined = AbortSignal.any([signal, callerSignal])
          const cancelled = Promise.withResolvers<never>()
          const abort = () => cancelled.reject(combined.reason)
          combined.throwIfAborted()
          combined.addEventListener('abort', abort, { once: true })
          try {
            options.validate(sessionId)
            const run = options.serialize(sessionId, async () => {
              combined.removeEventListener('abort', abort)
              combined.throwIfAborted()
              try {
                // It goes on for the next call when this one is cancelled.
                await host.duringWork(
                  () => host.prepareHistory(sessionId as SessionId),
                  combined
                )
                return await host.cleanupWork(() => action(combined), combined)
              } finally {
                options.changed(sessionId)
              }
            })
            return await Promise.race([run, cancelled.promise])
          } finally {
            combined.removeEventListener('abort', abort)
          }
        })
      } catch (error) {
        if (callerSignal?.aborted)
          throw new HyperFailure('cancelled', 'The command was cancelled.', {
            cause: error
          })
        throw error
      }
    })()
  }

  const ensureAgent = async (sessionId: string) => {
    const available = await host.ensureAgent(sessionId as SessionId)
    if ('refused' in available)
      throw operationFailure(available.refused, {
        sessionId,
        cause: available.refused
      })
  }
  return {
    ask: ({ sessionId, prompt, signal: caller }) =>
      host.duringWork(async working => {
        const signal =
          caller === undefined ? working : AbortSignal.any([working, caller])
        try {
          // Only opening holds the session's lock: a message sent to it does
          // not wait for the answer.
          return await ask(
            mutating(
              sessionId,
              () =>
                openSideQuestion(readHost, sessionId as SessionId, {
                  ...options,
                  signal
                }),
              signal
            ),
            prompt,
            signal
          )
        } catch (error) {
          if (caller?.aborted)
            throw new HyperFailure('cancelled', 'The command was cancelled.', {
              sessionId,
              cause: error
            })
          throw error
        }
      }),
    forkSession: input =>
      mutating(input.sessionId, async () => {
        if (
          input.copyHistory !== false &&
          !(await host.forksAsItIs(input.sessionId as SessionId))
        )
          await ensureAgent(input.sessionId)
        const child =
          input.copyHistory === false
            ? await forkWithoutHistory(readHost, input)
            : await forkSession(host, input)
        options.changed(child.sessionId)
        return child
      }),
    handoff: async input => {
      options.validate(input.sessionId)
      rejectRetiredTemplate(input)
      const summaryOption = input.summary
      if (summaryOption === undefined) {
        await host.prepareHistory(input.sessionId as SessionId)
        return handoff(readHost, input, operations)
      }
      return mutating(input.sessionId, async signal => {
        const plan = await planSwitch(readHost, input, operations)
        const summary =
          plan.mode === 'delta' && plan.fromTurn === null
            ? failedSummary(
                new HyperFailure('other', 'There is nothing new to summarize.')
              )
            : await summarizeRange(
                host,
                {
                  sessionId: input.sessionId,
                  ...(summaryOption !== true &&
                  summaryOption.words !== undefined
                    ? { words: summaryOption.words }
                    : {})
                },
                summaryOptions(signal),
                plan.mode === 'delta' ? (plan.fromTurn ?? undefined) : undefined
              ).catch(error => {
                signal.throwIfAborted()
                return failedSummary(error)
              })
        return handoff(readHost, input, operations, summary)
      })
    },
    planSwitch: async input => {
      options.validate(input.sessionId)
      await host.prepareHistory(input.sessionId as SessionId)
      return planSwitch(readHost, input, operations)
    },
    readTurns: input => {
      options.validate(input.sessionId)
      return (async function* () {
        const done = options.historyReadActivity?.(input.sessionId)
        try {
          await host.prepareHistory(input.sessionId as SessionId)
          const served = servedRead(input.sessionId)
          yield* readTurns(
            served.host,
            input,
            options.nameModel,
            options.reportRejectedEvent,
            options.report
          )
          return served.from()
        } finally {
          done?.()
        }
      })()
    },
    readConversation: input => {
      options.validate(input.sessionId)
      return (async () => {
        const done = options.historyReadActivity?.(input.sessionId)
        try {
          await host.prepareHistory(input.sessionId as SessionId)
          const served = servedRead(input.sessionId)
          return {
            ...(await readConversation(
              served.host,
              input,
              options.nameModel,
              options.reportRejectedEvent,
              options.report
            )),
            ...served.from()
          }
        } finally {
          done?.()
        }
      })()
    },
    restoreTo: input => {
      const diagnostic =
        options.report === undefined
          ? undefined
          : changeDiagnostic(
              options.report,
              'restoreConversation',
              input.sessionId,
              input.commandId
            )
      return mutating(
        input.sessionId,
        async signal => {
          let requested: { rebuild: boolean; checkpoint?: number } | undefined
          try {
            return await measureChangeAsync(diagnostic, 'restore', () =>
              restoreTo(host, input, {
                ...operations,
                diagnostic,
                signal,
                requestTurnIndex: (
                  _id,
                  rebuild = false,
                  checkpoint = requested?.checkpoint
                ) => {
                  requested = {
                    rebuild: rebuild || requested?.rebuild === true,
                    ...(checkpoint === undefined ? {} : { checkpoint })
                  }
                }
              })
            )
          } finally {
            if (requested !== undefined)
              options.requestTurnIndex?.(
                input.sessionId as SessionId,
                requested.rebuild,
                requested.checkpoint
              )
          }
        },
        undefined,
        diagnostic
      )
    },
    summarize: input =>
      mutating(input.sessionId, signal =>
        summarize(host, summarizeRequestOf(input), summaryOptions(signal))
      ),
    summarizeRange: input =>
      mutating(
        input.sessionId,
        signal => summarizeRange(readHost, input, summaryOptions(signal)),
        input.signal
      ),
    switchSession: ({ signal, ...input }) =>
      host.whileStopping(input.sessionId as SessionId, signal, () =>
        mutating(input.sessionId, () => {
          options.checkSettings(input.provider, {
            model: input.model,
            settings: input.settings ?? {}
          })
          return switchSession(readHost, input, operations)
        })
      )
  }

  function summaryOptions(
    signal: AbortSignal
  ): Parameters<typeof summarize>[2] {
    return {
      signal,
      sessionDirectory: sessionId =>
        join(options.directory, 'sessions', sessionId),
      canDeliverHandoff: options.canDeliverHandoff,
      ...(options.report === undefined ? {} : { report: options.report }),
      async scratchTarget(source, override) {
        const provider = override?.provider ?? source.providerId
        const { model: sourceModel, settings: stored } = source.settings
        const currentModel =
          typeof sourceModel === 'string' ? sourceModel : undefined
        const useStoredSelection =
          provider === source.providerId &&
          override?.model === undefined &&
          override?.settings === undefined
        const catalogue = useStoredSelection
          ? undefined
          : await options.catalogue(provider)
        const model =
          override?.model ??
          (provider === source.providerId
            ? currentModel
            : catalogue?.defaultModelId)
        if (model === undefined)
          throw new HyperFailure(
            'invalid-request',
            `${provider} names no default model. Name the summarizer's model.`,
            { provider }
          )
        const selection = useStoredSelection
          ? Selection.storedSelection({
              model,
              settings:
                stored !== null && typeof stored === 'object'
                  ? (stored as ResolvedSelection['settings'])
                  : {}
            })
          : Selection.resolve(catalogue, {
              model,
              ...(override?.settings === undefined
                ? {}
                : { settings: override.settings })
            })
        const target = await operations.target({
          source,
          provider,
          selection
        })
        return {
          ...target,
          settings: {
            ...target.settings,
            mcpServers: {},
            publicMcpServers: [],
            vendorTools: {
              helpers: 'off',
              questions: 'off',
              ...(target.settings['vendorTools'] !== null &&
              typeof target.settings['vendorTools'] === 'object' &&
              !Array.isArray(target.settings['vendorTools']) &&
              Reflect.get(target.settings['vendorTools'], 'memory') === 'off' &&
              options.canDisableMemory(provider)
                ? { memory: 'off' }
                : {})
            }
          },
          declaredTools: { tools: [], hash: 'empty' }
        }
      }
    }
  }
}
