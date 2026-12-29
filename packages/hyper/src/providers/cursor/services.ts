import { isAbsolute } from 'node:path'
import { HyperFailure } from '../../failure.js'
import { dataFolder } from '../../platform/data-folder.js'
import { type Catalogue, compareVersions } from '../catalogue.js'
import type { Provider as HarnessProvider } from '../contract.js'
import type {
  AccountEvidence,
  LimitsEvidence,
  ProviderOptions,
  ProviderSupport,
  SignIn,
  SignInOutcome
} from '../index.js'
import { createInstallRegistry, installRecipe } from '../install.js'
import type { VersionIssue } from '../options.js'
import { type ReportLine, silent } from '../report.js'
import {
  type InstallStart,
  type ResolvedProviderSetup,
  resolveLaunchLane,
  type SignInRequest
} from '../setup.js'
import { cursorCatalogue } from './catalogue.js'
import { CursorFailure } from './failure.js'
import { readCursorScratchHistory } from './history.js'
import { cursorLimitsFrom } from './limits.js'
import type { SdkModel } from './model-id.js'
import { cursorProviderId } from './provider-id.js'
import {
  installedSdkVersion,
  installSdk,
  sdkInstalled,
  sdkSupportsToolApproval,
  sdkVersion
} from './sdk-install.js'
import { cursorSetup } from './setup.js'
import { type CursorWorker, createCursorWorker } from './worker-client.js'

export const cursorInstallOffer = () => newInstalls(id).setup()

const id = cursorProviderId
const newInstalls = installRecipe(cursorSetup)

export const cursorVersionIssues = (
  version: string | undefined
): readonly [VersionIssue, ...VersionIssue[]] | undefined =>
  version !== undefined &&
  /^\d+\.\d+\.\d+$/.test(version) &&
  compareVersions(version, sdkVersion) < 0
    ? [
        {
          component: 'Cursor SDK',
          feature: 'Auto-accept edits',
          requiredVersion: sdkVersion,
          currentVersion: version
        }
      ]
    : undefined

const workerSdkVersionFromReply = (value: unknown): string | null =>
  value !== null &&
  typeof value === 'object' &&
  typeof Reflect.get(value, 'sdkVersion') === 'string'
    ? (Reflect.get(value, 'sdkVersion') as string)
    : null

const readModelsReply = (
  value: unknown
): { models: SdkModel[]; sdkVersion: string | null } => {
  if (Array.isArray(value))
    return { models: value as SdkModel[], sdkVersion: null }
  if (
    value !== null &&
    typeof value === 'object' &&
    Array.isArray(Reflect.get(value, 'models'))
  )
    return {
      models: Reflect.get(value, 'models') as SdkModel[],
      sdkVersion: workerSdkVersionFromReply(value)
    }
  throw CursorFailure.thrown('provider-unavailable', undefined, {
    message: 'Cursor returned an invalid model list.'
  })
}

type SignInAttempt = {
  cancel: () => void
  finished: Promise<SignInOutcome>
}

const deferred = <T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
} => {
  const box = {} as {
    resolve: (value: T) => void
    reject: (error: Error) => void
  }
  const promise = new Promise<T>((resolve, reject) => {
    box.resolve = resolve
    box.reject = reject
  })
  return { promise, resolve: box.resolve, reject: box.reject }
}

export const cursorSupport = {
  // Each path is one Hyper writes itself (sdk-worker.ts `open` and
  // `sendTurn`), except the three named last. Everything else is passed as
  // given.
  harnessOptions: {
    protectedKeys: [
      'model', // the session's model
      'mcpServers', // the session's MCP servers
      'local.cwd', // the session's folder
      'local.sandboxOptions', // Hyper starts Cursor with its sandbox off
      'local.onToolApproval', // approvals go to the consumer
      'local.customTools', // the host tools
      // Not written by Hyper, each kept for its own reason.
      'agentId', // Hyper owns the conversation identity
      // Hyper runs under the person's own sign-in (subscriptions only), as
      // with `env`.
      'apiKey',
      'cloud' // out of scope: Hyper drives local agents
    ]
  },
  images: { steer: false },
  toolImages: { hostTools: true },
  toolUi: false,
  changeModel: true,
  // Cursor takes the session's appended system prompt (`appendSystemPrompt`) inline
  // in front of a new conversation's first prompt.
  handoff: { deliver: true, inlineContext: true },
  // No fork: Cursor's SDK (1.6.1) has no call to fork or branch an agent,
  // and its checkpoint store reads and writes one agent's own state only.
  // T3 forks Cursor threads by handing history to a fresh session instead.
  fork: { latest: false, throughTurn: false, ephemeral: false },
  hostTools: 'changeable',
  // Only to continue a goal, inside a run the consumer started.
  vendorTurns: true,
  // No held work: the SDK (1.6.1) hides background shells from its stream and
  // has no call to list or stop them.
  work: false,
  turnDiff: false,
  continueTurn: { afterStop: true, afterFailure: true, afterProcessLoss: true },
  limitReset: 'none',
  questions: false,
  approvalNotes: true,
  messageRoles: ['user'],
  compaction: { instructions: false, whileTurnRuns: 'refused' },
  goals: false,
  commandsFromText: false,
  commands: false,
  vendorTools: {
    changeable: false,
    helpers: ['leave'],
    questions: ['leave']
  }
} satisfies ProviderSupport

export const createCursorServices = (
  options: ProviderOptions,
  nodeBinary: string,
  report: ReportLine = silent
) => {
  if (options.clientName.length === 0)
    throw new HyperFailure('invalid-request', 'The client name is not valid.', {
      provider: id
    })
  const clientName = options.clientName
  const directory =
    options.dataDirectory === undefined
      ? null
      : dataFolder.provider(options.dataDirectory, id)
  const worker =
    directory === null ? null : createCursorWorker(directory, nodeBinary)
  const installs =
    directory === null
      ? newInstalls(id, report)
      : createInstallRegistry(cursorSetup, id, {
          report,
          async runInProcess(input) {
            await installSdk(directory)(input)
            // Refresh account and catalogue capability checks. This services
            // worker is separate from the workers of the running agents.
            await worker?.stop()
          }
        })
  const installedVersion = (): string | null =>
    directory === null ? null : installedSdkVersion(directory)
  const installed = (): boolean => directory !== null && sdkInstalled(directory)
  const closed = { value: false }
  // Every call reaches the worker through here: a call would respawn a
  // stopped worker, so once `stopEverything` begins, none is made.
  const activeWorker = (): CursorWorker => {
    if (closed.value)
      throw CursorFailure.thrown('cancelled', undefined, {
        message: 'The Cursor provider is stopping.'
      })
    if (worker === null)
      throw CursorFailure.thrown('not-installed', undefined, {
        message: 'Cursor SDK is not installed.'
      })
    return worker
  }
  const providerState = {
    models: [] as SdkModel[],
    signIn: null as SignInAttempt | null
  }
  let modelsGeneration = 0
  const read = async (signal: AbortSignal): Promise<AccountEvidence<never>> => {
    if (!installed()) return { kind: 'missing' }
    const result = (await activeWorker().call(
      'status',
      undefined,
      undefined,
      signal
    )) as {
      status: string
      email?: string
    }
    const version =
      workerSdkVersionFromReply(result) ?? installedVersion() ?? undefined
    const issues = cursorVersionIssues(version)
    if (result.status !== 'logged-in' && result.status !== 'logged-out')
      throw CursorFailure.thrown('provider-unavailable', result, {
        message: 'Cursor did not report whether it is signed in.'
      })
    return result.status === 'logged-in'
      ? {
          kind: 'installed',
          version,
          ...(issues === undefined ? {} : { issues }),
          signIn: {
            kind: 'signed-in',
            method: null,
            account: { email: result.email ?? null, plan: null }
          }
        }
      : { kind: 'installed', version, signIn: { kind: 'signed-out' } }
  }
  const catalogue = async ({
    signal
  }: {
    signal: AbortSignal
  }): Promise<Catalogue> => {
    if (!installed())
      throw CursorFailure.thrown('not-installed', undefined, {
        message: 'Cursor SDK is not installed.'
      })
    const generation = ++modelsGeneration
    const { models, sdkVersion: workerVersion } = readModelsReply(
      await activeWorker().call('models', undefined, undefined, signal)
    )
    if (generation === modelsGeneration) providerState.models = models
    return cursorCatalogue(models, {
      toolApproval:
        workerVersion !== null && sdkSupportsToolApproval(workerVersion)
    })
  }
  const startSignIn = async (
    request: SignInRequest & { signal: AbortSignal }
  ): Promise<SignIn> => {
    resolveLaunchLane(cursorSetup, ['cursor-browser'] as const, request)
    if (!installed())
      throw CursorFailure.thrown('not-installed', undefined, {
        message: 'Cursor SDK is not installed.'
      })
    if (providerState.signIn !== null)
      throw CursorFailure.thrown('already-running', undefined, {
        message: 'Cursor sign-in is already running.'
      })
    const currentWorker = activeWorker()
    const controller = new AbortController()
    const url = deferred<string>()
    const abort = (failure: HyperFailure): void => {
      if (controller.signal.aborted) return
      controller.abort(failure)
      // Queue the SDK abort before another attempt can write its login.
      if (currentWorker.isRunning)
        void currentWorker.call('cancel-login').catch(() => undefined)
    }
    const progress = { linked: false }
    const finished = currentWorker
      .call(
        'login',
        { clientName },
        reply => {
          if (progress.linked || reply.event !== 'login-url' || !reply.url)
            return
          progress.linked = true
          url.resolve(reply.url)
        },
        controller.signal
      )
      .then((result): SignInOutcome => {
        controller.signal.throwIfAborted()
        if (!progress.linked)
          throw CursorFailure.thrown('provider-unavailable', undefined, {
            message: 'Cursor sign-in did not provide a URL.'
          })
        if (result !== 'signed-in')
          throw CursorFailure.thrown('provider-unavailable', undefined, {
            message: 'Cursor did not finish signing in.'
          })
        modelsGeneration++
        providerState.models = []
        return 'signed-in'
      })
      .catch((error: unknown): SignInOutcome => {
        const failure =
          error instanceof HyperFailure
            ? error
            : CursorFailure.thrown('provider-unavailable', error)
        url.reject(failure)
        if (failure.kind === 'cancelled') return 'cancelled'
        throw failure
      })
      .finally(() => {
        if (providerState.signIn === attempt) providerState.signIn = null
      })
    const attempt: SignInAttempt = {
      cancel: () =>
        abort(
          CursorFailure.thrown('cancelled', undefined, {
            message: 'Cursor sign-in was cancelled.'
          })
        ),
      finished
    }
    const cancel = () => attempt.cancel()
    if (request.signal.aborted) cancel()
    else request.signal.addEventListener('abort', cancel, { once: true })
    void finished
      .finally(() => request.signal.removeEventListener('abort', cancel))
      .catch(() => undefined)
    providerState.signIn = attempt
    void finished.catch(() => undefined)
    try {
      return { url: await url.promise, next: 'open-link', finished }
    } catch (error) {
      // Clear the attempt before the caller can retry after a startup failure.
      await finished.catch(() => undefined)
      throw error
    }
  }

  const cancelSignIn = async (): Promise<void> => {
    const attempt = providerState.signIn
    attempt?.cancel()
    await attempt?.finished.catch(() => undefined)
  }

  const limits = async (signal: AbortSignal): Promise<LimitsEvidence> => {
    if (!installed()) return { kind: 'not-installed' }
    const result = await activeWorker().call(
      'limits',
      undefined,
      undefined,
      signal
    )
    return cursorLimitsFrom(result, Date.now())
  }

  const currentSetup = (): ResolvedProviderSetup => {
    const setup = installs.setup()
    if (directory === null)
      return {
        ...setup,
        offer: { offered: false, reason: 'Needs a data folder.' }
      }
    const version = installedVersion()
    return {
      ...setup,
      ...(version === null
        ? {}
        : {
            notes: [...(setup.notes ?? []), `Installed Cursor SDK: ${version}.`]
          }),
      ...(version === sdkVersion
        ? {
            offer: {
              offered: false,
              reason: `Cursor SDK ${sdkVersion} is already installed.`
            }
          }
        : {})
    }
  }
  const closing = new AbortController()
  let unavailableScratchDelete: number | undefined
  const deleteScratch: NonNullable<HarnessProvider['deleteScratch']> = async ({
    vendorSessionId,
    settings,
    preserveUsage
  }) => {
    const cwd = settings['folder']
    if (
      typeof cwd !== 'string' ||
      !isAbsolute(cwd) ||
      vendorSessionId.startsWith('bc-')
    )
      throw new Error(
        'Cursor did not identify an owned local scratch conversation.'
      )
    const current = activeWorker()
    if (current.isRunning && current.generation === unavailableScratchDelete)
      return 'skipped'
    await preserveUsage(
      await readCursorScratchHistory(
        {},
        { agentId: vendorSessionId, cwd },
        closing.signal
      )
    )
    const pending = current.call('delete-scratch', {
      scratchId: vendorSessionId,
      cwd
    })
    const generation = current.generation
    const result = await pending.catch((error: unknown) => {
      // Workers that predate this operation use the dispatcher's default reply.
      if (
        error instanceof HyperFailure &&
        error.provider === id &&
        error.kind === 'other' &&
        error.message === 'Unknown operation'
      ) {
        unavailableScratchDelete = generation
        return 'skipped'
      }
      throw error
    })
    if (result === 'deleted' || result === 'skipped') return result
    throw new Error('Cursor did not confirm scratch deletion.')
  }

  return {
    setNodeBinary: (nodeBinary: string): void =>
      worker?.setNodeBinary(nodeBinary),
    get setup() {
      return currentSetup()
    },
    settleSetup: async () => currentSetup(),
    install: (input?: { signal?: AbortSignal }): Promise<InstallStart> =>
      directory === null
        ? Promise.resolve({
            outcome: 'not-offered',
            reason: 'Needs a data folder.'
          })
        : installs.begin({
            state: async () =>
              installedVersion() === null
                ? 'missing'
                : installedVersion() === sdkVersion
                  ? 'current'
                  : 'outdated',
            explicitExecutable: false,
            ...(input?.signal ? { signal: input.signal } : {})
          }),
    cancelInstall: installs.cancel,
    account: {
      checkForUpdate: async () => {
        const current = installedVersion()
        return current === null
          ? { kind: 'not-reported' as const }
          : {
              kind: 'reported' as const,
              current,
              latest: sdkVersion,
              available: current !== sdkVersion
            }
      },
      methods: {},
      read,
      signIn: { start: startSignIn, cancel: cancelSignIn },
      limits
    },
    models: { catalogue },
    deleteScratch,
    close: async () => {
      closed.value = true
      closing.abort()
      modelsGeneration++
      await cancelSignIn()
      await installs.stopAll()
      await worker?.stop()
    },
    /** @internal SDK model rows last fetched for catalogue (not Hyper catalogue). */
    sdkModels: (): readonly SdkModel[] => providerState.models
  }
}
