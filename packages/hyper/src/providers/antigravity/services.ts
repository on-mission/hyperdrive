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
const noteSkipped = (detail: string): void => {
  process.stderr.write(`hyper antigravity: diagnostic: skipped ${detail}\n`)
}

/** The outcome of the local install check. */
type Install =
  | { ok: true; path: string; version: string | undefined }
  | {
      ok: false
      status: Extract<AccountEvidence<never>, { kind: 'missing' }>
      missing: HyperFailure
    }

export const createAntigravityServices = (options: ProviderOptions) => {
  const installs = newInstallRegistry(antigravityProviderId)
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
    return versionReads.read(path, async () => {
      const [, output] = await tryit(() =>
        runCommand({
          argv: [path, '--version'],
          env: antigravityProcessEnvironment(),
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
  }
  /** Starts `agy usage --json`, for a signed-in account only. */
  const startUsage = (path: string, signal: AbortSignal) =>
    tryit(() =>
      runCommand({
        argv: [path, 'usage', '--json'],
        env: antigravityProcessEnvironment(),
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
  const runClean = (path: string, args: readonly string[]) =>
    runCommand({
      argv: [path, 'conversations', 'clean', ...args],
      env: antigravityProcessEnvironment(),
      signal: checks.signal
    })
  const cleanIsSupported = (path: string) =>
    cleanSupport.read(path, async () => {
      const help = await runClean(path, ['--help'])
      return help.status === 0 && /\[id\.\.\.\]/.test(help.stdout + help.stderr)
    })
  /** The dry-run named this id and no other conversation. */
  const previewNamesExactly = (stdout: string, vendorSessionId: string) =>
    /^Matched 1 (?:conversation\(s\)|main conversation\(s\) and 0 subagent\(s\)) to delete/m.test(
      stdout
    ) &&
    stdout
      .split('\n')
      .some(line => line.trimStart().split(/\s+/, 1)[0] === vendorSessionId)
  const requireExactPreview = (
    preview: { status: number | null; stdout: string },
    vendorSessionId: string
  ) => {
    if (
      preview.status !== 0 ||
      !previewNamesExactly(preview.stdout, vendorSessionId)
    )
      throw new Error(
        'Antigravity did not confirm that exactly the scratch conversation could be deleted.'
      )
  }
  const scratchUsage = async (vendorSessionId: string) => {
    const read = await readAntigravityHistory({
      scratchId: vendorSessionId,
      signal: checks.signal
    })
    return scratchRecords('Antigravity', {
      ...read,
      found: read.sources.some(report => report.files > 0)
    })
  }
  const finishClean = async (path: string, vendorSessionId: string) => {
    const result = await runClean(path, ['--yes', vendorSessionId])
    if (result.status !== 0)
      throw new Error(
        result.stderr.trim() || 'Antigravity did not confirm scratch deletion.'
      )
  }
  /**
   * `session/new` leaves a conversation file behind. `session/close` does
   * not remove it. A probe deletes only the id it was just given, and only
   * after agy confirms that id alone and the scratch has no usage to keep.
   */
  const discardEmptyProbe = async (vendorSessionId: string) => {
    if (!scratchIdPattern.test(vendorSessionId))
      throw new Error('Antigravity did not identify the scratch conversation.')
    const path = getExecutable()
    if (!(await cleanIsSupported(path)))
      throw new Error(
        'Antigravity did not confirm that exactly the scratch conversation could be deleted.'
      )
    requireExactPreview(
      await runClean(path, ['--dry-run', vendorSessionId]),
      vendorSessionId
    )
    const records = await scratchUsage(vendorSessionId)
    if (records.length > 0)
      throw new Error(
        'Antigravity probe session has usage to preserve. Its conversation was kept.'
      )
    await finishClean(path, vendorSessionId)
  }
  const runProbe = async (
    includeLimits: boolean,
    requireLimits: boolean,
    signal: AbortSignal
  ): Promise<{
    status: AccountEvidence<never>
    freshLimits: AccountLimits | null
  }> => {
    const found = await checkInstall(signal)
    if (!found.ok) return { status: found.status, freshLimits: null }
    const connection = await connections.openProbe(signal)
    let sessionId: string | null = null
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
          return {
            status: {
              kind: 'installed',
              version: found.version,
              signIn: { kind: 'signed-out' }
            },
            freshLimits: null
          }
        throw refused
      }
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
            readLimits(startUsage(found.path, signal), plan, signal)
          )()
        : ([undefined, null] as const)
      if (
        limitsError !== undefined &&
        (requireLimits || checks.signal.aborted || signal.aborted)
      )
        throw limitsError
      const limits = read ?? null
      return {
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
    } finally {
      try {
        await connections.release(connection)
      } finally {
        if (sessionId !== null) await discardEmptyProbe(sessionId)
      }
    }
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
    const found = await checkInstall(signal)
    if (!found.ok) throw found.missing
    const connection = await connections.openProbe(signal)
    let sessionId: string | null = null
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
      return AntigravityCatalog.catalogue(
        session,
        planFrom(session),
        Date.now(),
        noteSkipped
      )
    } finally {
      try {
        await connections.release(connection)
      } finally {
        if (sessionId !== null) await discardEmptyProbe(sessionId)
      }
    }
  }
  let catalogueValue: Awaited<ReturnType<typeof readCatalogue>> | undefined
  let catalogueGeneration = 0
  const catalogue = (options: { refresh?: boolean; signal: AbortSignal }) => {
    if (options.refresh === true) catalogueGeneration++
    if (options?.refresh !== true && catalogueValue !== undefined)
      return Promise.resolve(catalogueValue)
    const generation = ++catalogueGeneration
    return track(
      readCatalogue(options.signal).then(value => {
        if (generation === catalogueGeneration) catalogueValue = value
        return value
      })
    )
  }
  const deleteScratch: NonNullable<HarnessProvider['deleteScratch']> = async ({
    vendorSessionId,
    preserveUsage
  }) => {
    if (!scratchIdPattern.test(vendorSessionId))
      throw new Error('Antigravity did not identify the scratch conversation.')
    const path = getExecutable()
    if (!(await cleanIsSupported(path))) return 'skipped'
    requireExactPreview(
      await runClean(path, ['--dry-run', vendorSessionId]),
      vendorSessionId
    )
    await preserveUsage(await scratchUsage(vendorSessionId))
    await finishClean(path, vendorSessionId)
    return 'deleted'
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
