import { isAbsolute } from 'node:path'
import { tryit } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import type { AccountLimits } from '../../events/schema.js'
import { HyperFailure } from '../../failure.js'
import type { CommandOutput } from '../../platform/index.js'
import {
  findExecutable,
  requireDirectory,
  runCommand
} from '../../platform/index.js'
import { readScratchHistory } from '../../usage/history.js'
import type { Catalogue } from '../catalogue.js'
import type { Provider as HarnessProvider } from '../contract.js'
import type {
  AccountEvidence,
  Provider,
  ProviderAccount,
  ProviderOptions,
  ProviderSupport,
  SignIn,
  SignInOutcome
} from '../index.js'
import { signInResult } from '../index.js'
import { installRecipe } from '../install.js'
import { type ReportLine, silent } from '../report.js'

type CodexEvidence = AccountEvidence<keyof typeof methods>

import type { CommandList } from '../../events/commands.js'
import { supportsSignIn } from '../options.js'
import { resolveLaunchLane } from '../setup.js'
import { accountStatus, methods } from './account.js'
import type { AppServer } from './app-server.js'
import { handshake, openAppServer } from './app-server.js'
import { catalogueFromProbe, listModelRows } from './catalogue.js'
import { codexCommandList } from './commands.js'
import { codexProcessEnvironment } from './environment.js'
import { CodexFailure } from './failure.js'
import { codexHistory } from './history.js'
import { type CodexResult, codexThreadIdSchema } from './protocol.js'
import { codexProviderId } from './provider-id.js'
import { codexLaunch, codexSetup, codexStartableLaneIds } from './setup.js'
import { limitsFromRead } from './usage.js'
import { readVersionToken } from './version.js'

const loginCompletedSchema = z.object({
  loginId: z.string().nullable().optional(),
  success: z.boolean(),
  error: z.string().nullable().optional()
})

type LoginCompleted = {
  loginId: string | null
  success: boolean
  error: string | null
}

type LoginWait =
  | { kind: 'done'; body: LoginCompleted }
  | { kind: 'cancelled' }
  | { kind: 'closed'; failure: HyperFailure }

type SignInRun = {
  cancel: () => void
  server: AppServer | null
}

// The version line, if Codex provided one.
type VersionRead = { version: string | null }

const isSignInUrl = (url: string): boolean => /^https?:\/\//i.test(url)

/** What the user is shown: the link, and for a device code the code to type there. */
type PublishedLink =
  | { url: string; next: 'open-link' }
  | { url: string; code: string; next: 'show-code' }

type LoginStarted = CodexResult['account/login/start']

/** The login Codex started, as what to show and the id to wait on; null when it is not the type asked for. */
const readLoginLink = (
  type: 'chatgpt' | 'chatgptDeviceCode',
  started: LoginStarted
): { loginId: string; published: PublishedLink } | null => {
  if (started.type !== type || !('loginId' in started)) return null
  if (started.loginId.length === 0) return null
  if (started.type === 'chatgpt') {
    return isSignInUrl(started.authUrl)
      ? {
          loginId: started.loginId,
          published: { url: started.authUrl, next: 'open-link' }
        }
      : null
  }
  if (started.type === 'chatgptDeviceCode') {
    return isSignInUrl(started.verificationUrl) && started.userCode.length > 0
      ? {
          loginId: started.loginId,
          published: {
            url: started.verificationUrl,
            code: started.userCode,
            next: 'show-code'
          }
        }
      : null
  }
  return null
}

const codexFailure = CodexFailure.thrown

const unchecked = 'Codex could not be checked.'

const asCodexFailure = (error: Error): HyperFailure => {
  if (error instanceof HyperFailure) {
    if (error.provider !== undefined) return error
    return codexFailure(error.kind, error.message, error)
  }
  const message = error.message.length > 0 ? error.message : unchecked
  return codexFailure('other', message, error)
}

const toCodexFailure = (error: unknown): HyperFailure =>
  error instanceof Error
    ? asCodexFailure(error)
    : codexFailure('other', unchecked, error)

const outputText = (output: CommandOutput): string =>
  `${output.stdout}\n${output.stderr}`

const tail = (output: CommandOutput): string => {
  const text = [output.stdout, output.stderr].filter(Boolean).join('\n')
  return text.length === 0 ? '' : ` ${text}`
}

const rawVersion = (output: CommandOutput): string | null => {
  const token =
    readVersionToken(output.stdout) ?? readVersionToken(output.stderr)
  if (token !== null) return token
  const line = output.stdout.trim().split('\n')[0]?.trim() ?? ''
  if (line.length === 0) return null
  return output.stdout
}

const readCompleted = (
  params: JsonValue | undefined
): LoginCompleted | null => {
  const parsed = loginCompletedSchema.safeParse(params)
  if (!parsed.success) return null
  return {
    loginId: parsed.data.loginId ?? null,
    success: parsed.data.success,
    error: parsed.data.error ?? null
  }
}

const waitForLogin = (input: {
  loginId: string
  early: readonly LoginCompleted[]
  deliver: { current: ((body: LoginCompleted) => void) | null }
  cancelWait: Promise<void>
  closed: Promise<HyperFailure>
}): Promise<LoginWait> =>
  new Promise(resolve => {
    const state: { settled: boolean } = { settled: false }
    const finish = (value: LoginWait): void => {
      if (state.settled) return
      state.settled = true
      input.deliver.current = null
      resolve(value)
    }
    const accept = (body: LoginCompleted): void => {
      if (body.loginId !== null && body.loginId !== input.loginId) return
      finish({ kind: 'done', body })
    }
    input.deliver.current = accept
    for (const body of input.early) accept(body)
    void input.cancelWait.then(() => finish({ kind: 'cancelled' }))
    void input.closed.then(failure => finish({ kind: 'closed', failure }))
  })

const newInstallRegistry = installRecipe(codexSetup)

const codexDisplayName = 'Codex'

export const codexSupport = {
  // Each path is one Hyper writes into the thread's config itself
  // (thread-configuration.ts). Everything else is passed as given.
  harnessOptions: {
    protectedKeys: [
      'features.mcp_tool_list_changed', // on when host tools can change live
      // Written when the session turns helpers off.
      'agents.enabled',
      'features.multi_agent',
      'features.multi_agent_v2',
      // Written when the session turns memory off.
      'features.memories',
      'memories.use_memories',
      'memories.generate_memories',
      // Written when the session turns questions off.
      'tools.experimental_request_user_input.enabled',
      // The session's MCP servers and the host tools are written under it. A
      // consumer's own MCP servers go through the session's `mcpServers`.
      'mcp_servers',
      'model_reasoning_effort', // the session's effort
      // Sent as explicit thread and turn parameters, which go over the
      // config's value (driver.ts, thread-configuration.ts).
      'model', // the session's model
      'approval_policy', // the session's permission level
      'sandbox_mode', // the session's permission level
      // A turn's sandbox policy replaces the whole policy, these included.
      'sandbox_workspace_write',
      'service_tier', // the session's speed
      'developer_instructions' // the session's appended prompt
    ]
  },
  images: { steer: true, paths: true, roles: ['user'] },
  toolImages: { hostTools: true },
  toolUi: { readResource: true, callTool: true },
  handoff: { deliver: true, inlineContext: false },
  // thread/fork: latest, through a turn (`lastTurnId`, inclusive), and
  // ephemeral (kept only by the running app-server).
  fork: { latest: true, throughTurn: true, ephemeral: true },
  changeModel: true,
  hostTools: 'changeable',
  vendorTurns: true,
  // Background terminals (commands that outlive their turn) and Codex's
  // thread queue, both experimental methods. Terminals die with the
  // app-server; the queue is kept. Resuming the thread restarts an active
  // goal, so a reopen can start work.
  work: {
    kinds: ['task', 'queued'],
    list: ['task', 'queued'],
    cancel: ['task', 'queued'],
    cancelAll: false,
    readOutput: false,
    queuedControls: ['reorder', 'edit', 'start'],
    survivesRestart: ['queued'],
    resumesOnReopen: true
  },
  turnDiff: true,
  continueTurn: { afterStop: true, afterFailure: true, afterProcessLoss: true },
  limitReset: 'derived',
  questions: {
    multiple: true,
    multiSelect: false,
    descriptions: true,
    text: true
  },
  approvalNotes: false,
  messageRoles: ['user', 'system'],
  compaction: { instructions: false, whileTurnRuns: 'refused' },
  goals: {
    setStartsTurn: false,
    acrossTurns: true,
    state: true,
    pause: true,
    tokenBudget: true
  },
  // Codex runs a skill from `$name` anywhere in a message (seen live on
  // 0.177.4). A `/name` reaches the model as words.
  commandsFromText: true,
  commands: { withoutSession: true },
  vendorTools: {
    // Codex ignores new config on a thread it has open.
    changeable: false,
    helpers: ['leave', 'off'],
    questions: ['leave', 'off'],
    memory: ['leave', 'off']
  }
} satisfies ProviderSupport

const createCodex = (input: {
  clientName: string
  explicitPath?: string
  home?: string
  report: ReportLine
}) => {
  const installs = newInstallRegistry(codexProviderId, input.report)
  const { clientName, explicitPath, home } = input
  const state: {
    chain: Promise<void>
    closed: boolean
    probe: AppServer | null
    signing: SignInRun | null
  } = {
    chain: Promise.resolve(),
    closed: false,
    probe: null,
    signing: null
  }
  const signIns = new Set<Promise<void>>()
  const updateChecks = new Set<Promise<unknown>>()
  const checks = new AbortController()

  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = state.chain.then(work, work)
    state.chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const findBinary = (): string =>
    findExecutable({
      name: 'codex',
      homeFolders: ['AppData/Local/Programs/OpenAI/Codex/bin'],
      ...(explicitPath === undefined ? {} : { explicitPath })
    })

  const locate = (): string | CodexEvidence => {
    try {
      return findBinary()
    } catch (error) {
      if (error instanceof HyperFailure && error.kind === 'not-installed') {
        return { kind: 'missing' }
      }
      throw error
    }
  }

  const runCodex = (
    bin: string,
    args: readonly string[],
    signal: AbortSignal
  ): Promise<CommandOutput> =>
    runCommand({
      argv: [bin, ...args],
      signal: AbortSignal.any([checks.signal, signal]),
      env: codexProcessEnvironment(home === undefined ? {} : { home })
    })

  const runUpdateCheck = async (signal: AbortSignal) => {
    try {
      const output = await runCodex(findBinary(), ['doctor', '--json'], signal)
      const [error, raw] = tryit(() => JSON.parse(output.stdout) as unknown)()
      const parsed = z
        .object({
          codexVersion: z.string().nullish(),
          checks: z.object({
            'updates.status': z.object({
              details: z.object({
                'latest version': z.string().min(1),
                'latest version status': z.enum([
                  'newer version is available',
                  'current version is not older'
                ])
              })
            })
          })
        })
        .safeParse(raw)
      if (error !== undefined || !parsed.success)
        throw codexFailure(
          'provider-unavailable',
          `Codex update check returned incomplete data (exit ${output.status ?? 'none'}).${tail(output)}`,
          error ?? output
        )
      const details = parsed.data.checks['updates.status'].details
      return {
        kind: 'reported' as const,
        current: parsed.data.codexVersion ?? null,
        latest: details['latest version'],
        available:
          details['latest version status'] === 'newer version is available'
      }
    } catch (error) {
      throw toCodexFailure(error)
    }
  }

  const checkForUpdate = (signal: AbortSignal) => {
    const check = runUpdateCheck(signal)
    updateChecks.add(check)
    void check.finally(() => updateChecks.delete(check)).catch(() => undefined)
    return check
  }

  const stopProbeOnShutdown = (
    server: AppServer,
    signal: AbortSignal
  ): void => {
    const stop = (): void => {
      void server.stop()
    }
    if (signal.aborted) {
      void server.stop()
      return
    }
    signal.addEventListener('abort', stop, { once: true })
    void server.closed.then(() => {
      signal.removeEventListener('abort', stop)
    })
  }

  const openProbe = async (
    bin: string,
    inputSignal: AbortSignal
  ): Promise<AppServer> => {
    const signal = AbortSignal.any([checks.signal, inputSignal])
    if (signal.aborted) {
      throw codexFailure('cancelled', 'The command was cancelled.')
    }
    const server = await openAppServer({
      clientName,
      executable: bin,
      ...(home === undefined ? {} : { home })
    })
    state.probe = server
    stopProbeOnShutdown(server, signal)
    if (signal.aborted) {
      if (state.probe === server) state.probe = null
      await server.stop()
      throw codexFailure('cancelled', 'The command was cancelled.')
    }
    return server
  }

  const withProbe = async <T>(
    bin: string,
    signal: AbortSignal,
    work: (server: AppServer) => Promise<T>
  ): Promise<T> => {
    const server = await openProbe(bin, signal)
    try {
      await handshake(server, clientName)
      return await work(server)
    } finally {
      if (state.probe === server) state.probe = null
      await server.stop()
    }
  }

  // The raw `--version` run behind cached reads and fresh refreshes: a launcher
  // whose own file is unchanged can still launch a different Codex.
  const probeVersion = async (
    bin: string,
    signal: AbortSignal
  ): Promise<VersionRead> => {
    const output = await runCodex(bin, ['--version'], signal)
    if (output.status !== 0) {
      throw codexFailure(
        'provider-unavailable',
        `Codex could not report its version.${tail(output)}`,
        output
      )
    }
    return { version: rawVersion(output) }
  }

  const refreshVersion = probeVersion

  const readSignedIn = async (
    bin: string,
    signal: AbortSignal
  ): Promise<boolean> => {
    const output = await runCodex(bin, ['login', 'status'], signal)
    if (output.status === 0) return true
    if (output.status === 1 && outputText(output).includes('Not logged in')) {
      return false
    }
    throw codexFailure(
      'provider-unavailable',
      `Codex could not report whether it is signed in.${tail(output)}`,
      output
    )
  }

  const readAccount = (
    bin: string,
    signal: AbortSignal
  ): Promise<Extract<CodexEvidence, { kind: 'installed' }>['signIn']> =>
    withProbe(bin, signal, async server => {
      const signIn = accountStatus(
        await server.request('account/read', { refreshToken: false })
      )
      return signIn
    })

  const inspect = async (signal: AbortSignal): Promise<CodexEvidence> => {
    const located = locate()
    if (typeof located !== 'string') return located
    const [, version] = await tryit(() => refreshVersion(located, signal))()
    signal.throwIfAborted()
    const signIn = !(await readSignedIn(located, signal))
      ? { kind: 'signed-out' as const }
      : await readAccount(located, signal)
    return {
      kind: 'installed',
      ...(version?.version == null ? {} : { version: version.version }),
      signIn
    }
  }

  const requireBinary = (): Promise<string> =>
    exclusive(async () => findBinary())

  const launchBinary = (): string => findBinary()

  const startSignIn = async (
    options: Parameters<
      NonNullable<ProviderAccount<string>['signIn']>['start']
    >[0]
  ): Promise<SignIn> => {
    const lane = resolveLaunchLane(codexSetup, codexStartableLaneIds, options)
    const loginType = codexLaunch[lane]
    if (state.closed)
      throw codexFailure('cancelled', 'The command was cancelled.')
    if (state.signing !== null) {
      throw codexFailure('already-running', 'A sign-in is already in progress.')
    }
    const signInState: {
      cancelRequested: boolean
      releaseCancel: () => void
      urlSettled: boolean
      publishUrl: (link: PublishedLink) => void
      failUrl: (error: HyperFailure) => void
      failure: HyperFailure | null
    } = {
      cancelRequested: false,
      releaseCancel: () => undefined,
      urlSettled: false,
      publishUrl: (_link: PublishedLink): void => undefined,
      failUrl: (_error: HyperFailure): void => undefined,
      failure: null
    }
    const cancelWait = new Promise<void>(resolve => {
      signInState.releaseCancel = resolve
    })
    const current: SignInRun = {
      server: null,
      cancel: () => {
        signInState.cancelRequested = true
        signInState.releaseCancel()
        const server = current.server
        if (server !== null) void server.stop()
      }
    }
    state.signing = current
    const onAbort = () => current.cancel()
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
    const urlReady = new Promise<PublishedLink>((resolve, reject) => {
      signInState.publishUrl = link => {
        if (signInState.urlSettled) return
        signInState.urlSettled = true
        resolve(link)
      }
      signInState.failUrl = error => {
        if (signInState.urlSettled) return
        signInState.urlSettled = true
        reject(error)
      }
    })
    const finished = (async (): Promise<SignInOutcome> => {
      const runState: {
        server: AppServer | null
        loginId: string | null
        cancelRemote: boolean
        unsubscribe: () => void
      } = {
        server: null,
        loginId: null,
        cancelRemote: false,
        unsubscribe: () => undefined
      }
      const cancelRemoteLogin = async (): Promise<void> => {
        if (
          !runState.cancelRemote ||
          runState.loginId === null ||
          runState.server === null
        )
          return
        runState.cancelRemote = false
        const id = runState.loginId
        const running = runState.server
        await tryit(() =>
          running.request('account/login/cancel', { loginId: id })
        )()
      }
      try {
        if (signInState.cancelRequested) {
          throw codexFailure('cancelled', 'The sign-in was cancelled.')
        }
        const bin = await requireBinary()
        if (signInState.cancelRequested) {
          throw codexFailure('cancelled', 'The sign-in was cancelled.')
        }
        runState.server = await openAppServer({
          clientName,
          executable: bin,
          ...(home === undefined ? {} : { home })
        })
        current.server = runState.server
        if (signInState.cancelRequested) {
          throw codexFailure('cancelled', 'The sign-in was cancelled.')
        }
        await handshake(runState.server, clientName)
        const early: LoginCompleted[] = []
        const deliver: { current: ((body: LoginCompleted) => void) | null } = {
          current: null
        }
        runState.unsubscribe = runState.server.onNotification(
          'account/login/completed',
          params => {
            const body = readCompleted(params)
            if (body === null) return
            if (deliver.current === null) early.push(body)
            else deliver.current(body)
          }
        )
        const started = await runState.server.request('account/login/start', {
          type: loginType
        })
        const link = readLoginLink(loginType, started)
        if (link === null) {
          throw codexFailure(
            'provider-unavailable',
            'Codex returned an unexpected sign-in response.'
          )
        }
        runState.loginId = link.loginId
        runState.cancelRemote = true
        signInState.publishUrl(link.published)
        const completion = await waitForLogin({
          loginId: link.loginId,
          early,
          deliver,
          cancelWait,
          closed: runState.server.closed
        })
        if (completion.kind === 'done' && completion.body.success) {
          runState.cancelRemote = false
          const account = await runState.server.request('account/read', {
            refreshToken: false
          })
          const confirmed = accountStatus(account)
          if (
            confirmed.kind !== 'signed-in' ||
            !supportsSignIn(codexProviderId, confirmed.method, methods)
          ) {
            throw codexFailure(
              'provider-unavailable',
              'Codex did not finish signing in.'
            )
          }
          catalogueValue = null
          catalogueGeneration++
          return 'signed-in'
        }
        await cancelRemoteLogin()
        if (signInState.cancelRequested || completion.kind === 'cancelled') {
          return 'cancelled'
        }
        if (completion.kind === 'closed') {
          // The words stay plain; why the app-server stopped is the cause.
          throw codexFailure(
            'provider-unavailable',
            'Codex stopped unexpectedly.',
            completion.failure
          )
        }
        throw codexFailure(
          'provider-unavailable',
          'Codex did not finish signing in.'
        )
      } catch (error) {
        await cancelRemoteLogin()
        if (signInState.cancelRequested) {
          signInState.failure = codexFailure(
            'cancelled',
            'The sign-in was cancelled.'
          )
          return 'cancelled'
        }
        // A thrown value that is not an Error carries nothing to report.
        signInState.failure =
          error instanceof Error
            ? asCodexFailure(error)
            : codexFailure('other', unchecked, error)
        throw signInState.failure
      } finally {
        runState.unsubscribe()
        current.server = null
        if (state.signing === current) state.signing = null
        if (runState.server !== null) await runState.server.stop()
        if (signInState.failure !== null && !signInState.urlSettled) {
          signInState.failUrl(signInState.failure)
        }
        if (!signInState.urlSettled && signInState.failure === null) {
          signInState.failUrl(
            codexFailure('other', 'Codex could not start signing in.')
          )
        }
      }
    })()
    const done = finished.then(
      () => undefined,
      () => undefined
    )
    void done.then(() => options.signal.removeEventListener('abort', onAbort))
    signIns.add(done)
    void done.then(() => signIns.delete(done))
    const published = await urlReady
    return signInResult({
      ...published,
      lane: options?.lane,
      finished
    })
  }

  const cancelSignIn = async (): Promise<void> => {
    state.signing?.cancel()
  }

  let catalogueValue: Catalogue | null = null
  let catalogueGeneration = 0
  const catalogue = (options: {
    refresh?: boolean
    signal: AbortSignal
  }): Promise<Catalogue> => {
    if (options.signal.aborted) return Promise.reject(options.signal.reason)
    if (options.refresh === true) catalogueGeneration++
    if (options.refresh !== true && catalogueValue !== null)
      return Promise.resolve(catalogueValue)
    return exclusive(async () => {
      options.signal.throwIfAborted()
      if (options.refresh !== true && catalogueValue !== null)
        return catalogueValue
      const generation = ++catalogueGeneration
      const located = findBinary()
      const value = await withProbe(located, options.signal, server =>
        catalogueFromProbe({
          probe: {
            readAccount: () =>
              server.request('account/read', { refreshToken: false }),
            listRows: () =>
              listModelRows(params => server.request('model/list', params), {
                includeHidden: true
              })
          },
          now: Date.now()
        })
      )
      if (generation === catalogueGeneration) catalogueValue = value
      return value
    })
  }

  // Plan limits on demand, from the app server. Spends no turn. Only a
  // ready ChatGPT sign-in has plan limits: an API key or a signed-out
  // Codex has no windows. A failed limits read is reported to the caller.
  // Both requests go out at once: the account read alone takes most of a
  // second. The limits answer is used only for a ready ChatGPT sign-in.
  // Sending the limits read before the account is known is deliberate: it is
  // an ordinary request, so a token refresh it causes is Codex's own normal
  // behaviour, and a refusal (signed out, an API key) is caught and dropped.
  const readPlanLimits = (bin: string, signal: AbortSignal) =>
    withProbe(bin, signal, async server => {
      const rateLimits = server.request('account/rateLimits/read', {})
      rateLimits.catch(() => undefined)
      const account = accountStatus(
        await server.request('account/read', { refreshToken: false })
      )
      if (account.kind !== 'signed-in') return { kind: 'signed-out' as const }
      if (!supportsSignIn(codexProviderId, account.method, methods))
        return { kind: 'not-reported' as const }
      try {
        return {
          kind: 'read' as const,
          limits: limitsFromRead(await rateLimits, Date.now())
        }
      } catch (error) {
        throw toCodexFailure(error)
      }
    })

  const limits = (signal: AbortSignal) =>
    exclusive(async () => {
      signal.throwIfAborted()
      const located = locate()
      return typeof located === 'string'
        ? await readPlanLimits(located, signal)
        : { kind: 'not-installed' as const }
    })

  const closeServices = async (): Promise<void> => {
    state.closed = true
    checks.abort()
    state.signing?.cancel()
    await Promise.allSettled([...updateChecks])
    const probe = state.probe
    state.probe = null
    const stopped = await Promise.allSettled([
      installs.stopAll({ settlePending: true }),
      probe?.stop(),
      ...signIns,
      state.chain
    ])
    const failed = stopped.find(result => result.status === 'rejected')
    if (failed !== undefined) throw failed.reason
  }

  const install: Provider['install'] = options =>
    installs.begin({
      state: async () => (typeof locate() === 'string' ? 'current' : 'missing'),
      explicitExecutable: explicitPath !== undefined,
      ...(options?.signal === undefined ? {} : { signal: options.signal })
    })

  const deleteScratch: NonNullable<HarnessProvider['deleteScratch']> = async ({
    vendorSessionId,
    preserveUsage
  }) => {
    const threadId = codexThreadIdSchema.parse(vendorSessionId)
    return exclusive(() =>
      withProbe(launchBinary(), checks.signal, async server => {
        const { thread } = await server.request('thread/read', {
          threadId,
          includeTurns: false
        })
        if (
          thread.id !== threadId ||
          thread.path === null ||
          !isAbsolute(thread.path)
        )
          throw new Error(
            'Codex did not identify a saved transcript for the scratch thread.'
          )
        await preserveUsage(
          await readScratchHistory(
            thread.path,
            codexHistory(home === undefined ? {} : { home }),
            vendorSessionId
          )
        )
        await server.request('thread/delete', { threadId })
        return 'deleted' as const
      })
    )
  }

  // A fresh app-server with no thread: the list is the folder's, and nothing
  // is left in Codex's own thread list.
  const listCommands = ({
    folder,
    signal
  }: {
    folder: string
    signal: AbortSignal
  }): Promise<CommandList> =>
    withProbe(launchBinary(), signal, async server =>
      codexCommandList(await server.request('skills/list', { cwds: [folder] }))
    )

  const provider = {
    id: codexProviderId,
    displayName: codexDisplayName,
    company: 'OpenAI',
    get setup() {
      return installs.setup(explicitPath !== undefined)
    },
    // The offer depends only on whether an executable was passed: no read.
    settleSetup: async () => installs.setup(explicitPath !== undefined),
    install,
    cancelInstall: installs.cancel,
    account: {
      methods,
      read: (signal: AbortSignal) =>
        exclusive(() => {
          signal.throwIfAborted()
          return inspect(signal)
        }),
      checkForUpdate,
      signIn: { start: startSignIn, cancel: cancelSignIn },
      limits
    },
    models: { catalogue },
    commands: { list: listCommands },
    usageHistory: () => codexHistory(home === undefined ? {} : { home }),
    deleteScratch,
    close: closeServices,
    launch: async () => ({
      executablePath: launchBinary(),
      env: codexProcessEnvironment({
        clientName,
        ...(home === undefined ? {} : { home })
      })
    })
  }
  return provider
}

export const codexInstallOffer = () =>
  newInstallRegistry(codexProviderId).setup()

export const createCodexServices = (
  options: ProviderOptions,
  report: ReportLine = silent
) => {
  if (options.clientName.length === 0) {
    throw codexFailure('invalid-request', 'The client name is not valid.')
  }
  return createCodex({
    report,
    clientName: options.clientName,
    ...(options.executable === undefined
      ? {}
      : { explicitPath: options.executable }),
    ...(options.home === undefined
      ? {}
      : { home: requireDirectory(options.home) })
  })
}
