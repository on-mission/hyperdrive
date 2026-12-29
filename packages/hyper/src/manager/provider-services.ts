import type { CommandList } from '../events/commands.js'
import type { SessionSettings } from '../events/values.js'
import {
  describeFailure,
  HyperFailure,
  unsupportedByProvider
} from '../failure.js'
import { readDeletedBindings } from '../host/deleted-sessions.js'
import { dataFolder } from '../platform/data-folder.js'
import type { Selection } from '../providers/catalogue.js'
import { Catalogue } from '../providers/catalogue.js'
import {
  findProvider,
  type AnyProvider as Provider
} from '../providers/contract.js'
import {
  checkForUpdate,
  readProviderStatus
} from '../providers/read-account.js'
import type { InstallResult } from '../providers/setup.js'
import type { HyperVendorSession } from '../usage/history.js'
import { createUsageHistory } from '../usage/history.js'
import type { Diagnostic } from './public.js'
import type { SessionManager } from './types.js'

export type ProviderServiceMethods = Pick<
  SessionManager,
  | 'setup'
  | 'install'
  | 'cancelInstall'
  | 'status'
  | 'checkForUpdate'
  | 'startSignIn'
  | 'submitSignIn'
  | 'listCatalogue'
  | 'usageHistory'
  | 'planLimits'
>

export const readProviderLimits = async (
  provider: Provider,
  signal: AbortSignal
) => {
  const answer = await provider.account.limits?.(signal)
  switch (answer?.kind) {
    case undefined:
    case 'not-reported':
      return null
    case 'read':
      return answer.limits
    case 'signed-out':
      throw new HyperFailure('signed-out', 'The provider is not signed in.', {
        provider: provider.id
      })
    case 'not-installed':
      throw new HyperFailure(
        'not-installed',
        'The provider is not installed.',
        { provider: provider.id }
      )
  }
}

export const createProviderServices = (options: {
  directory: string
  providers: readonly Provider[]
  readiness?: { ready: Promise<void>; signal: AbortSignal }
  assertOpen(): void
  bindings(): Promise<readonly HyperVendorSession[]>
  report?: (diagnostic: Diagnostic) => void
}) => {
  const reportedInstalls = new WeakSet<Promise<InstallResult>>()
  const usage = createUsageHistory({
    cacheFile: dataFolder.usageHistoryCache(options.directory)
  })
  const lookup = (providerId: string) =>
    findProvider(options.providers, providerId)
  const requireProvider = (providerId: string): Provider => {
    options.assertOpen()
    const provider = lookup(providerId)
    if (provider === undefined)
      throw new HyperFailure(
        'invalid-request',
        'No provider is registered with that id.',
        { provider: providerId }
      )
    return provider
  }
  const readyProvider = async (
    providerId: string,
    signal?: AbortSignal
  ): Promise<Provider> => {
    const provider = requireProvider(providerId)
    await options.readiness?.ready
    if (signal?.aborted)
      throw new HyperFailure('cancelled', 'The command was cancelled.', {
        provider: providerId
      })
    if (options.readiness?.signal.aborted)
      throw new HyperFailure(
        'hyper-unavailable',
        'The session manager is stopping.'
      )
    options.assertOpen()
    return provider
  }
  const requireCapability = <T>(value: T | undefined, provider: string): T => {
    if (value === undefined)
      throw new HyperFailure(
        'provider-unavailable',
        'This provider does not support that operation.',
        { provider }
      )
    return value
  }
  const report = (
    message: string,
    context: Omit<Diagnostic, 'message'> = {}
  ): void => {
    try {
      options.report?.({ message, ...context })
    } catch {
      /* Report is an observer. */
    }
  }
  const lifetime = new AbortController()
  const cancelled = (provider: string) =>
    new HyperFailure('cancelled', 'The command was cancelled.', { provider })
  const call = async <T>(
    provider: string,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> => {
    const combined =
      signal === undefined
        ? lifetime.signal
        : AbortSignal.any([lifetime.signal, signal])
    if (combined.aborted) throw cancelled(provider)
    let abort: (() => void) | undefined
    const stopped = new Promise<never>((_resolve, reject) => {
      // Let a failure already queued by the harness settle before cancellation.
      abort = () => {
        setImmediate(() => reject(cancelled(provider)))
      }
      combined.addEventListener('abort', abort, { once: true })
    })
    try {
      return await Promise.race([run(combined), stopped])
    } catch (error) {
      if (combined.aborted)
        throw new HyperFailure('cancelled', 'The command was cancelled.', {
          provider,
          cause: error
        })
      throw error
    } finally {
      if (abort !== undefined) combined.removeEventListener('abort', abort)
    }
  }
  const methods: ProviderServiceMethods = {
    async setup({ provider: providerId, signal }) {
      return call(providerId, signal, async current => {
        const provider = await readyProvider(providerId, current)
        return structuredClone(
          await requireCapability(provider.setup, providerId).read(current)
        )
      })
    },
    async install({ provider: providerId, signal }) {
      return call(providerId, signal, async current => {
        const provider = await readyProvider(providerId, current)
        const startedAt = Date.now()
        const start = await requireCapability(
          provider.setup?.install,
          providerId
        ).call(provider.setup, { signal: current })
        if (
          start.outcome === 'started' &&
          !reportedInstalls.has(start.run.result)
        ) {
          reportedInstalls.add(start.run.result)
          const elapsed = () => Date.now() - startedAt
          void start.run.result
            .then(result => {
              if (result.outcome !== 'failed') return
              const exit =
                'exitCode' in result ? ` exitCode=${result.exitCode}` : ''
              const details =
                'message' in result ? [result.message] : (result.tail ?? [])
              report(
                [
                  `${providerId} install ${start.run.runId} failed: reason=${result.reason}${exit} durationMs=${elapsed()}`,
                  ...details
                ].join('\n'),
                { provider: providerId }
              )
            })
            .catch(error =>
              report(
                `${providerId} install ${start.run.runId} failed: durationMs=${elapsed()}\n${describeFailure(error).message}`,
                { provider: providerId, error }
              )
            )
        }
        return start
      })
    },
    async cancelInstall({ provider: providerId, runId }) {
      const provider = await readyProvider(providerId)
      return requireCapability(provider.setup?.cancelInstall, providerId).call(
        provider.setup,
        { runId }
      )
    },
    async checkForUpdate({ provider: providerId, signal }) {
      return call(providerId, signal, async current =>
        checkForUpdate(await readyProvider(providerId, current), current)
      )
    },
    async status({ provider: providerId, signal }) {
      return call(providerId, signal, async current =>
        readProviderStatus(await readyProvider(providerId, current), current)
      )
    },
    async startSignIn({ provider: providerId, lane, inputs, signal }) {
      const signIn = await call(providerId, signal, async current => {
        const { account } = await readyProvider(providerId, current)
        if (current.aborted) throw cancelled(providerId)
        return requireCapability(account.signIn?.start, providerId).call(
          account.signIn,
          {
            ...(lane === undefined ? {} : { lane }),
            ...(inputs === undefined ? {} : { inputs }),
            signal: current
          }
        )
      })
      void signIn.finished.catch(error => {
        const detail = describeFailure(error)
        if (detail.kind !== 'cancelled')
          report(`${providerId} sign-in failed: ${detail.message}`, {
            provider: providerId,
            error
          })
      })
      return signIn
    },
    async submitSignIn({ provider: providerId, inputs, signal }) {
      return call(providerId, signal, async current => {
        const { account } = await readyProvider(providerId, current)
        if (current.aborted) throw cancelled(providerId)
        return requireCapability(account.signIn?.submit, providerId).call(
          account.signIn,
          inputs
        )
      })
    },
    async listCatalogue({ provider: providerId, refresh, signal }) {
      return call(providerId, signal, async waiter => {
        const { models } = await readyProvider(providerId, waiter)
        if (waiter.aborted) throw cancelled(providerId)
        return requireCapability(models?.catalogue, providerId).call(models, {
          ...(refresh === undefined ? {} : { refresh }),
          signal: waiter
        })
      })
    },
    async usageHistory({ timeZone, since }) {
      options.assertOpen()
      // A deletion is written down before its session goes, so one that happens
      // in between is found in at least one of the two.
      const current = await options.bindings()
      let deletedIncomplete = false
      const deleted = await readDeletedBindings(
        options.directory,
        (line, reason) => {
          deletedIncomplete = true
          report(
            `Deleted session usage line ${line} could not be read: ${reason}`
          )
        }
      ).catch(error => {
        deletedIncomplete = true
        report(
          `Deleted session usage could not be read: ${describeFailure(error).message}`,
          { error }
        )
        return []
      })
      const history = await usage.read({
        timeZone,
        ...(since === undefined ? {} : { since }),
        sources: options.providers.flatMap(provider =>
          provider.usageHistory === undefined
            ? []
            : [
                {
                  providerId: provider.id,
                  source: provider.usageHistory(),
                  parseModelId: provider.models?.parseModelId
                }
              ]
        ),
        hyperSessions: [...current, ...deleted]
      })
      return {
        ...history,
        incomplete: deletedIncomplete || history.incomplete === true
      }
    },
    async planLimits({ provider: providerId, signal }) {
      return call(providerId, signal, async current =>
        readProviderLimits(await readyProvider(providerId, current), current)
      )
    }
  }
  const selectionCatalogue = async (providerId: string) =>
    lookup(providerId)?.models?.catalogue === undefined
      ? undefined
      : methods.listCatalogue({ provider: providerId })

  return {
    methods,
    cancel() {
      lifetime.abort()
    },
    selectionCatalogue,
    checkSettings(
      providerId: string,
      input: {
        model: string
        settings: Readonly<Record<string, string | boolean | null>>
      }
    ) {
      lookup(providerId)?.agent.checkSettings?.({
        model: input.model,
        settings: Object.fromEntries(
          Object.entries(input.settings).filter(
            (entry): entry is [string, string | boolean] => entry[1] !== null
          )
        )
      })
    },
    /**
     * A provider's list for a folder, asked of the harness now. Throws when
     * the provider lists nothing, or cannot list without a session.
     */
    async listFolderCommands(input: {
      providerId: string
      folder: string
      sessionId?: string
      settings?: SessionSettings
      signal?: AbortSignal
    }): Promise<CommandList> {
      const { providerId, folder, sessionId, settings, signal } = input
      return call(providerId, signal, async current => {
        const provider = await readyProvider(providerId, current)
        if (provider.support.commands === false)
          throw unsupportedByProvider(
            providerId,
            'commands',
            'This provider lists no commands or skills.',
            sessionId
          )
        const commands = provider.commands
        if (commands === undefined && provider.support.commands.withoutSession)
          throw new HyperFailure(
            'provider-unavailable',
            'This provider declares support.commands.withoutSession but gives no commands.list.',
            {
              provider: providerId,
              ...(sessionId === undefined ? {} : { sessionId })
            }
          )
        if (commands === undefined)
          throw unsupportedByProvider(
            providerId,
            'commands.withoutSession',
            'This provider lists its commands only in a running session.',
            sessionId
          )
        return commands.list({
          folder,
          ...(settings === undefined ? {} : { settings }),
          signal: current
        })
      })
    },
    /** How this provider gives a session's list, or the failure that says it gives none. */
    sessionCommands(providerId: string, sessionId: string) {
      const provider = requireProvider(providerId)
      if (provider.support.commands === false)
        throw unsupportedByProvider(
          providerId,
          'commands',
          'This provider lists no commands or skills.',
          sessionId
        )
      if (provider.agent.asksCommands !== undefined)
        return provider.agent.asksCommands
      if (provider.agent.announcedCommands !== undefined)
        return 'announced' as const
      if (provider.commands !== undefined) return 'folder' as const
      throw new HyperFailure(
        'provider-unavailable',
        'This provider declares support.commands but gives no way to list them: no commands.list, agent.asksCommands or agent.announcedCommands.',
        { provider: providerId, sessionId }
      )
    },
    metadata(providerId: string) {
      try {
        const provider = lookup(providerId)
        return provider === undefined
          ? undefined
          : {
              support: provider.support,
              queuedPromptFormat: provider.queuedPromptFormat,
              startsCommand: provider.startsCommand?.bind(provider),
              parseModelId: provider.models?.parseModelId
            }
      } catch {
        return undefined
      }
    },
    async resolveStart(providerId: string, selection: Selection) {
      return Catalogue.resolve(
        await selectionCatalogue(providerId).catch(() => undefined),
        selection
      )
    },
    async close({ providers = true }: { providers?: boolean } = {}) {
      await Promise.all([
        usage
          .close()
          .catch(error => report(describeFailure(error).message, { error })),
        ...(providers
          ? [...new Set(options.providers)].map(async provider => {
              try {
                await provider?.close?.()
              } catch (error) {
                report(
                  `Provider close failed: ${describeFailure(error).message}`,
                  { provider: provider.id, error }
                )
              }
            })
          : [])
      ])
    }
  }
}
