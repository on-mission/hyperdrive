import { homedir } from 'node:os'
import { tryit } from 'radash'
import type { AccountLimits } from '../../events/schema.js'
import { HyperFailure } from '../../failure.js'
import { findExecutable, runCommand } from '../../platform/index.js'
import { historyRecordReader } from '../../usage/history.js'
import { scratchRecords } from '../../usage/history-record-files.js'
import type { Provider as HarnessProvider } from '../contract.js'
import { createExecutableVersionCache } from '../executable-version-cache.js'
import type {
  AccountEvidence,
  Provider,
  ProviderOptions,
  ProviderSupport
} from '../index.js'
import { installRecipe } from '../install.js'
import { type ReportLine, silent } from '../report.js'
import { limitsFrom, planFrom } from './account.js'
import { AntigravityCatalog } from './catalog.js'
import { createAntigravityConnections } from './connection.js'
import { antigravityProcessEnvironment } from './environment.js'
import { AntigravityFailure } from './failure.js'
import { readAntigravityHistory } from './history.js'
import { AntigravityModelId } from './model-id.js'
import { antigravityPrices } from './prices.js'
import { antigravityProviderId } from './provider-id.js'
import { readSessionNew } from './session-new.js'
import { antigravitySetup } from './setup.js'
import { createAntigravitySignIn } from './sign-in.js'
import { readVersionToken } from './version.js'

const newInstallRegistry = installRecipe(antigravitySetup)

const antigravityDisplayName = 'Antigravity'

/** What a scratch delete did: nothing to delete, or the conversation is gone. */
type ScratchDelete = 'skipped' | 'deleted'

/** The outcome of the local install check. */
type Install =
  | { ok: true; path: string; version: string | undefined }
  | {
      ok: false
      status: Extract<AccountEvidence<never>, { kind: 'missing' }>
      missing: HyperFailure
    }

/**
 * agy's conversation store belongs to the process's profile, so every
 * cleanup in this process shares one lane, whatever the service instance.
 */
let cleanupTurn: Promise<unknown> = Promise.resolve()
const cleanupLane = <T>(task: () => Promise<T>): Promise<T> => {
  const turn = cleanupTurn.then(task, task)
  cleanupTurn = turn.catch(() => undefined)
  return turn
}

/** Test seams: the pauses between retried deletes. */
export type AntigravityServicesTuning = {
  cleanupRetryDelaysMs?: readonly number[]
}

export const createAntigravityServices = (
  options: ProviderOptions,
  report: ReportLine = silent,
  tuning: AntigravityServicesTuning = {}
) => {
  const installs = newInstallRegistry(antigravityProviderId, report)
  if (options.clientName.length === 0)
    throw new HyperFailure('invalid-request', 'The client name is not valid.', {
      provider: antigravityProviderId
    })
  if (options.home !== undefined)
    throw new HyperFailure(
      'invalid-request',
      'Antigravity does not support a provider home override.'
    )
  // Aborted when the provider stops, so no command outlives a Quit.
  const checks = new AbortController()
  // Stopping waits for in-flight probes to unwind.
  const work = new Set<Promise<unknown>>()
  const getExecutable = (): string => {
    if (connections.stopped)
      throw new HyperFailure('cancelled', 'Antigravity provider stopped.', {
        provider: antigravityProviderId
      })
    try {
      return findExecutable({
        name: 'agy',
        homeFolders: ['AppData/Local/agy/bin'],
        ...(options.executable === undefined
          ? {}
          : { explicitPath: options.executable })
      })
    } catch (error) {
      throw AntigravityFailure.thrown('not-installed', error)
    }
  }
  // Track account and catalogue probes until they close.
  const connections = createAntigravityConnections({
    executable: getExecutable,
    clientName: options.clientName
  })
  // The last `agy --version` read, kept for as long as the binary at that
  // path is unchanged, so checking an unchanged install starts no process.
  // A read with no version is not kept, so the next check tries again.
  const versionReads = createExecutableVersionCache<Install>({
    keep: install => install.ok && install.version !== undefined
  })
  const readInstall = (
    signal: AbortSignal,
    path: string,
    env: Record<string, string>
  ): Promise<Install> =>
    versionReads.read(path, async () => {
      const [, output] = await tryit(() =>
        runCommand({
          argv: [path, '--version'],
          env,
          signal: AbortSignal.any([checks.signal, signal])
        })
      )()
      if (checks.signal.aborted || signal.aborted)
        throw new HyperFailure('cancelled', 'The command was cancelled.')
      const version =
        output?.status === 0
          ? (readVersionToken(output.stdout) ?? undefined)
          : undefined
      return { ok: true, path, version }
    })
  /**
   * Check that the binary exists and read its version when available.
   * This never starts `agy acp` or runs `agy usage`.
   */
  const checkInstall = async (signal: AbortSignal): Promise<Install> => {
    const [missing, path] = tryit(getExecutable)()
    if (missing !== undefined) {
      if (missing instanceof HyperFailure && missing.kind === 'not-installed')
        return {
          ok: false,
          status: { kind: 'missing' },
          missing
        }
      throw missing
    }
    return readInstall(signal, path, antigravityProcessEnvironment())
  }
  /**
   * One agy binary and the environment that selects its profile. A probe
   * resolves both once and uses that pair to create, preview, and delete.
   * `home` is taken at the same moment, so a later HOME change cannot point
   * the usage read at a different profile than the one agy was given.
   */
  const captureProfile = (): {
    env: Record<string, string>
    home: string
  } => {
    const env = antigravityProcessEnvironment()
    return { env, home: env['HOME'] ?? homedir() }
  }
  const launchProbe = ():
    | {
        ok: true
        executable: string
        env: Record<string, string>
        home: string
      }
    | { ok: false; missing: HyperFailure } => {
    const [missing, executable] = tryit(getExecutable)()
    if (missing !== undefined) {
      if (missing instanceof HyperFailure && missing.kind === 'not-installed')
        return { ok: false, missing }
      throw missing
    }
    return { ok: true, executable, ...captureProfile() }
  }
  /** Starts `agy usage --json`, for a signed-in account only. */
  const startUsage = (
    path: string,
    env: Record<string, string>,
    signal: AbortSignal
  ) =>
    tryit(() =>
      runCommand({
        argv: [path, 'usage', '--json'],
        env,
        signal: AbortSignal.any([checks.signal, signal])
      })
    )()

  /** The account's limits from `agy usage`, or null when it gave no data. */
  const readLimits = async (
    started: ReturnType<typeof startUsage>,
    plan: string | null,
    signal: AbortSignal
  ): Promise<AccountLimits | null> => {
    const [failed, usage] = await started
    if (failed !== undefined) {
      // Stopping is not a failed read: it ends the probe.
      if (checks.signal.aborted || signal.aborted) throw failed
      throw AntigravityFailure.thrown('provider-unavailable', failed)
    }
    // agy 1.6.1 fails this way for an account without quota data, such as
    // Enterprise: an answer, not a failed read.
    if (
      usage.status !== 0 &&
      usage.stderr.includes('no quota summary is available for this account')
    )
      return null
    if (usage.status !== 0)
      throw AntigravityFailure.thrown('provider-unavailable', usage, {
        message:
          [usage.stderr, usage.stdout].filter(Boolean).join('\n') ||
          'Antigravity usage read failed.'
      })
    const limits = limitsFrom(usage.stdout, plan, Date.now())
    if (limits === null)
      throw AntigravityFailure.thrown('provider-unavailable', usage.stdout, {
        message: 'Antigravity sent plan limits Hyper cannot read.'
      })
    return limits
  }
  const scratchIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
  // Help that names `[id...]` is a property of this binary, like `--version`.
  const cleanSupport = createExecutableVersionCache<boolean>({
    keep: () => true
  })
  const runClean = (
    path: string,
    env: Record<string, string>,
    args: readonly string[]
  ) =>
    runCommand({
      argv: [path, 'conversations', 'clean', ...args],
      env,
      signal: checks.signal
    })
  const cleanIsSupported = (path: string, env: Record<string, string>) =>
    cleanSupport.read(path, async () => {
      const help = await runClean(path, env, ['--help'])
      return help.status === 0 && /\[id\.\.\.\]/.test(help.stdout + help.stderr)
    })
  const previewRefusal =
    'Antigravity did not confirm that exactly the scratch conversation could be deleted.'
  /**
   * agy 1.6.4 `conversations clean --dry-run <id>` prints this document
   * and nothing else. Any other shape is not a confirmation.
   *
   * Matched 1 conversation(s) to delete (416.0 KB on disk):
   *   ID                                    SIZE      MODIFIED    ROLE  TITLE
   *   <id>  416.0 KB  <date>  main  (untitled)
   *
   * Dry run only; no changes made.
   */
  const dryRunConfirms = (
    stdout: string,
    stderr: string,
    vendorSessionId: string
  ): boolean => {
    if (stderr.trim() !== '') return false
    const lines = stdout.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n')
    if (lines.length !== 5 || lines[3] !== '') return false
    if (lines[4] !== 'Dry run only; no changes made.') return false
    const header = lines[0]?.match(
      /^Matched (\d+) conversation\(s\) to delete \((.+) on disk\):$/
    )
    const size = header?.[2]
    if (
      header === null ||
      header === undefined ||
      header[1] !== '1' ||
      size === undefined ||
      !/^\d+(?:\.\d+)? [A-Za-z]+$/.test(size)
    )
      return false
    if (
      lines[1]?.trim().replaceAll(/\s+/g, ' ') !== 'ID SIZE MODIFIED ROLE TITLE'
    )
      return false
    const row = lines[2]
      ?.trim()
      .match(
        /^([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})\s+(\d+(?:\.\d+)? [A-Za-z]+)\s+\d{4}-\d{2}-\d{2}\s+main\s+\S.*$/
      )
    if (row?.[1] !== vendorSessionId || row[2] !== size) return false
    const ids =
      stdout.match(/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}/g) ??
      []
    return ids.length === 1 && ids[0] === vendorSessionId
  }
  const requireExactPreview = (
    preview: { status: number | null; stdout: string; stderr: string },
    vendorSessionId: string
  ) => {
    if (
      preview.status !== 0 ||
      !dryRunConfirms(preview.stdout, preview.stderr, vendorSessionId)
    )
      throw new Error(previewRefusal)
  }
  const scratchUsage = async (
    vendorSessionId: string,
    env: Record<string, string>,
    home: string
  ) => {
    const read = await readAntigravityHistory({
      scratchId: vendorSessionId,
      signal: checks.signal,
      env,
      home
    })
    return scratchRecords('Antigravity', {
      ...read,
      found: read.sources.some(report => report.files > 0)
    })
  }
  const keptMessage =
    'Antigravity probe session has usage to preserve. Its conversation was kept.'
  const retryDelays = tuning.cleanupRetryDelaysMs ?? [250, 1000, 3000]
  const pause = (ms: number) =>
    new Promise<void>(resolve => setTimeout(resolve, ms))
  /**
   * The exact target, read again before each attempt. `gone` only when agy
   * says this id is not found. Any other preview must be the one conversation
   * this call named, or nothing is deleted.
   */
  const previewTarget = async (
    path: string,
    env: Record<string, string>,
    vendorSessionId: string
  ): Promise<'gone' | 'present'> => {
    const result = await runClean(path, env, ['--dry-run', vendorSessionId])
    // agy's absence message, for this id and nothing else. Any other failure
    // is not proof the conversation is gone, so it stops the delete.
    if (
      result.status !== 0 &&
      result.stdout.trim() === '' &&
      result.stderr.trim() ===
        `Error: conversation "${vendorSessionId}" not found`
    )
      return 'gone'
    requireExactPreview(result, vendorSessionId)
    return 'present'
  }
  /**
   * Deletes the one conversation this call named. Before every attempt the
   * target is previewed again and `preserve` checks the facts that keep it,
   * so a refused delete is retried only while both still hold.
   * `skipped`: agy had no such conversation. `deleted`: it is gone now.
   */
  const deleteExactly = async (
    path: string,
    env: Record<string, string>,
    vendorSessionId: string,
    preserve: () => Promise<void>
  ): Promise<ScratchDelete> => {
    for (let attempt = 0; ; attempt++) {
      if ((await previewTarget(path, env, vendorSessionId)) === 'gone')
        return attempt === 0 ? 'skipped' : 'deleted'
      await preserve()
      const result = await runClean(path, env, ['--yes', vendorSessionId])
      if (result.status === 0) return 'deleted'
      const delay = retryDelays[attempt]
      if (delay === undefined) {
        // agy's own output, as it printed it: a failure names its cause here.
        const output = [result.stderr, result.stdout]
          .map(text => text.trimEnd())
          .filter(text => text !== '')
          .join('\n')
        const head = `Antigravity did not delete the scratch conversation after ${attempt + 1} attempts (exit ${result.status ?? 'none'}).`
        throw new Error(output === '' ? head : `${head}\n${output}`)
      }
      await pause(delay)
    }
  }
  const discardEmptyProbe = async (
    vendorSessionId: string,
    path: string,
    env: Record<string, string>,
    home: string
  ) => {
    if (!scratchIdPattern.test(vendorSessionId))
      throw new Error('Antigravity did not identify the scratch conversation.')
    if (!(await cleanIsSupported(path, env))) throw new Error(previewRefusal)
    await deleteExactly(path, env, vendorSessionId, async () => {
      const records = await scratchUsage(vendorSessionId, env, home)
      if (records.length > 0) throw new Error(keptMessage)
    })
  }
  const textOf = (error: unknown): string =>
    error instanceof Error && error.message.length > 0
      ? error.message
      : 'Antigravity probe failed.'
  /** Each cleanup runs alone, so two probes never dry-run or delete at once. */
  const oneCleanup = cleanupLane
  /**
   * Cleanup never changes the probe's answer. A failed release or scratch
   * deletion is a diagnostic, and the probe keeps its own result or error.
   */
  const finishProbe = async <T>(
    connection: Awaited<ReturnType<typeof connections.openProbe>>,
    sessionId: string | null,
    launch: {
      executable: string
      env: Record<string, string>
      home: string
    },
    outcome: { ok: true; value: T } | { ok: false; error: unknown }
  ): Promise<T> => {
    const cleanups: unknown[] = []
    try {
      await connections.release(connection)
    } catch (error) {
      cleanups.push(error)
    }
    if (sessionId !== null) {
      try {
        await oneCleanup(() =>
          discardEmptyProbe(
            sessionId,
            launch.executable,
            launch.env,
            launch.home
          )
        )
      } catch (error) {
        cleanups.push(error)
      }
    }
    for (const error of cleanups)
      report(`hyper antigravity: diagnostic: probe cleanup: ${textOf(error)}`)
    if (!outcome.ok) throw outcome.error
    return outcome.value
  }
  const runProbe = async (
    includeLimits: boolean,
    requireLimits: boolean,
    signal: AbortSignal
  ): Promise<{
    status: AccountEvidence<never>
    freshLimits: AccountLimits | null
  }> => {
    const launch = await launchProbe()
    if (!launch.ok)
      return {
        status: { kind: 'missing' },
        freshLimits: null
      }
    const found = await readInstall(signal, launch.executable, launch.env)
    if (!found.ok) return { status: found.status, freshLimits: null }
    const connection = await connections.openProbe(signal, {
      executable: launch.executable,
      env: launch.env
    })
    let sessionId: string | null = null
    let outcome:
      | {
          ok: true
          value: {
            status: AccountEvidence<never>
            freshLimits: AccountLimits | null
          }
        }
      | { ok: false; error: unknown }
    try {
      // session/new is the vendor's no-turn, active-profile authentication read.
      const [refused, result] = await tryit(() =>
        connection.request('session/new', {
          cwd: process.cwd(),
          mcpServers: []
        })
      )()
      if (refused !== undefined) {
        // Only agy's own sign-in refusal means signed out. -32000 is also
        // the generic server error, and that one is a failed probe.
        if (refused instanceof HyperFailure && refused.kind === 'signed-out')
          outcome = {
            ok: true,
            value: {
              status: {
                kind: 'installed',
                version: found.version,
                signIn: { kind: 'signed-out' }
              },
              freshLimits: null
            }
          }
        else throw refused
      } else {
        const session = readSessionNew(result)
        if (session.sessionId === null || session.sessionId === undefined)
          throw AntigravityFailure.thrown('provider-unavailable', result, {
            message: 'No active Antigravity session.'
          })
        sessionId = session.sessionId
        const plan = planFrom(session)
        // The usage command runs only once session/new has found a signed-in
        // account: run signed out, it might start a sign-in.
        const [limitsError, read] = includeLimits
          ? await tryit(() =>
              readLimits(
                startUsage(launch.executable, launch.env, signal),
                plan,
                signal
              )
            )()
          : ([undefined, null] as const)
        if (
          limitsError !== undefined &&
          (requireLimits || checks.signal.aborted || signal.aborted)
        )
          throw limitsError
        const limits = read ?? null
        outcome = {
          ok: true,
          value: {
            freshLimits: limits,
            status: {
              kind: 'installed',
              version: found.version,
              signIn: {
                kind: 'signed-in',
                method: null,
                account: {
                  plan,
                  email: null
                }
              }
            }
          }
        }
      }
    } catch (error) {
      outcome = { ok: false, error }
    }
    return finishProbe(connection, sessionId, launch, outcome)
  }
  /** Tracks work that stopping must wait for. */
  const track = <T>(task: Promise<T>): Promise<T> => {
    work.add(task)
    void task.finally(() => work.delete(task)).catch(() => undefined)
    return task
  }
  const probe = (
    includeLimits: boolean,
    requireLimits: boolean,
    signal: AbortSignal
  ): ReturnType<typeof runProbe> =>
    track(runProbe(includeLimits, requireLimits, signal))

  /** A separate no-turn read; it never runs as part of status or list. */
  const readCatalogue = async (signal: AbortSignal) => {
    const launch = await launchProbe()
    if (!launch.ok) throw launch.missing
    const found = await readInstall(signal, launch.executable, launch.env)
    if (!found.ok) throw found.missing
    const connection = await connections.openProbe(signal, {
      executable: launch.executable,
      env: launch.env
    })
    let sessionId: string | null = null
    let outcome:
      | {
          ok: true
          value: Awaited<ReturnType<typeof AntigravityCatalog.catalogue>>
        }
      | { ok: false; error: unknown }
    try {
      const [refused, result] = await tryit(() =>
        connection.request('session/new', {
          cwd: process.cwd(),
          mcpServers: []
        })
      )()
      if (refused !== undefined) throw refused
      const session = readSessionNew(result)
      if (!session.sessionId)
        throw AntigravityFailure.thrown('provider-unavailable', result, {
          message: 'Antigravity did not start a catalogue session.'
        })
      sessionId = session.sessionId
      outcome = {
        ok: true,
        value: AntigravityCatalog.catalogue(
          session,
          planFrom(session),
          Date.now(),
          detail => report(`hyper antigravity: diagnostic: skipped ${detail}`)
        )
      }
    } catch (error) {
      outcome = { ok: false, error }
    }
    return finishProbe(connection, sessionId, launch, outcome)
  }
  let catalogueValue: Awaited<ReturnType<typeof readCatalogue>> | undefined
  type CatalogueRead = Awaited<ReturnType<typeof readCatalogue>>
  type Flight = {
    read: Promise<CatalogueRead>
    controller: AbortController
    waiters: number
  }
  let catalogueFlight: Flight | undefined
  const cancelled = () =>
    new HyperFailure(
      'cancelled',
      'The Antigravity catalogue read was cancelled.'
    )
  /**
   * A caller waits for the shared read and leaves it on its own signal. The
   * read itself stops only when every caller has left it.
   */
  const joinFlight = (flight: Flight, signal: AbortSignal) =>
    new Promise<CatalogueRead>((resolve, reject) => {
      let waiting = true
      const finish = () => {
        if (!waiting) return false
        waiting = false
        signal.removeEventListener('abort', onAbort)
        return true
      }
      const onAbort = () => {
        if (!finish()) return
        flight.waiters--
        if (flight.waiters === 0) {
          // Unjoinable at once: a caller arriving now starts a new read.
          if (catalogueFlight === flight) catalogueFlight = undefined
          flight.controller.abort()
        }
        reject(cancelled())
      }
      flight.waiters++
      signal.addEventListener('abort', onAbort, { once: true })
      flight.read.then(
        value => {
          if (finish()) resolve(value)
        },
        error => {
          if (finish()) reject(error)
        }
      )
    })
  let catalogueGeneration = 0
  const catalogue = (options: { refresh?: boolean; signal: AbortSignal }) => {
    if (options.refresh === true) catalogueGeneration++
    if (options.signal.aborted) return Promise.reject(cancelled())
    if (options.refresh !== true && catalogueValue !== undefined)
      return Promise.resolve(catalogueValue)
    // A read already in flight answers a plain read too: two probes at
    // once would make the same scratch conversation twice.
    if (
      options.refresh !== true &&
      catalogueFlight !== undefined &&
      !catalogueFlight.controller.signal.aborted
    )
      return joinFlight(catalogueFlight, options.signal)
    const generation = ++catalogueGeneration
    const controller = new AbortController()
    const read = track(
      readCatalogue(controller.signal).then(value => {
        if (generation === catalogueGeneration) catalogueValue = value
        return value
      })
    )
    const flight: Flight = { read, controller, waiters: 0 }
    catalogueFlight = flight
    const clear = () => {
      if (catalogueFlight === flight) catalogueFlight = undefined
    }
    read.then(clear, clear)
    return joinFlight(flight, options.signal)
  }
  const deleteScratch: NonNullable<HarnessProvider['deleteScratch']> = async ({
    vendorSessionId,
    preserveUsage
  }) => {
    if (!scratchIdPattern.test(vendorSessionId))
      throw new Error('Antigravity did not identify the scratch conversation.')
    return oneCleanup<ScratchDelete>(async () => {
      const path = getExecutable()
      const profile = captureProfile()
      if (!(await cleanIsSupported(path, profile.env))) return 'skipped'
      return deleteExactly(path, profile.env, vendorSessionId, async () => {
        await preserveUsage(
          await scratchUsage(vendorSessionId, profile.env, profile.home)
        )
      })
    })
  }

  const signIn = createAntigravitySignIn({
    connections,
    executable: getExecutable,
    signedIn: async signal => {
      const { status } = await probe(false, false, signal)
      return status.kind === 'installed' && status.signIn.kind === 'signed-in'
    }
  })

  return {
    id: antigravityProviderId,
    displayName: antigravityDisplayName,
    company: 'Google',
    parseModelId: AntigravityModelId.parse,
    get setup() {
      return installs.setup(options.executable !== undefined)
    },
    // The offer depends only on whether an executable was passed: no read.
    settleSetup: async () => installs.setup(options.executable !== undefined),
    cancelInstall: installs.cancel,
    install: (request?: { signal?: AbortSignal }) =>
      installs.begin({
        state: async () =>
          (await checkInstall(request?.signal ?? checks.signal)).ok
            ? 'current'
            : 'missing',
        explicitExecutable: options.executable !== undefined,
        ...(request?.signal === undefined ? {} : { signal: request.signal })
      }),
    account: {
      methods: {},
      read: async (signal: AbortSignal) =>
        (await probe(false, false, signal)).status,
      checkForUpdate: async () => ({ kind: 'not-reported' as const }),
      limits: async (signal: AbortSignal) => {
        const { status, freshLimits } = await probe(true, true, signal)
        if (status.kind === 'missing') return { kind: 'not-installed' as const }
        if (status.signIn.kind === 'signed-out')
          return { kind: 'signed-out' as const }
        return freshLimits === null
          ? { kind: 'not-reported' as const }
          : { kind: 'read' as const, limits: freshLimits }
      },
      signIn
    },
    models: { catalogue },
    deleteScratch,
    usageHistory: () =>
      historyRecordReader(readAntigravityHistory, antigravityPrices),
    async close() {
      await installs.stopAll()
      // Commands in flight are cancelled and every `agy acp` is closed
      // before anything is awaited, so a hung child cannot hold a Quit.
      checks.abort()
      await signIn.cancel()
      await connections.stopAll([...work])
    }
  }
}

export const antigravityMetadata = {
  id: antigravityProviderId,
  displayName: antigravityDisplayName,
  company: 'Google',
  parseModelId: AntigravityModelId.parse,
  get setup() {
    return newInstallRegistry(antigravityProviderId).setup()
  }
}
