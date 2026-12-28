import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  type BooleanOption,
  type Catalogue,
  type CatalogueModel,
  type Choice,
  HyperFailure,
  type InstallResult,
  type InstallStart,
  isSupportedPlatform,
  type Option,
  type ProviderSetup,
  ProviderStatus,
  type ResolvedProviderSetup,
  readProviderLimits,
  readProviderStatus,
  type SelectOption
} from '@on-mission/hyperdrive'
import type { ProviderOptions } from '@on-mission/hyperdrive/providers'
import {
  ArgumentError,
  dataDirectoryArg,
  expandHome,
  parseArguments
} from './arguments.js'
import { openUrl, refuseControlCharacters } from './browser.js'
import {
  installHelp,
  loginHelp,
  modelsHelp,
  setupHelp,
  statusHelp
} from './help.js'
import {
  builtInProviders,
  openProvider,
  type ProviderEntry,
  providersWithoutHome,
  requireProvider
} from './providers.js'
import { clean, cleanLine, formatLimitsLine, unreachable } from './render.js'

// openProvider supplies the client name.
type Provider = ReturnType<ProviderEntry['create']>
type AccountLimits = NonNullable<Awaited<ReturnType<typeof readProviderLimits>>>

type ProviderPaths = Omit<ProviderOptions, 'clientName'>

const optionalValue = (
  value: string | undefined,
  name: string
): string | undefined => {
  if (value === undefined) return undefined
  if (value.length === 0) throw new ArgumentError(`The ${name} is not valid.`)
  return value
}

const proofHome = (home: string | undefined): string => {
  const refusal =
    'Sign-in from the command line only runs in a folder under ~/.tails-proof/homes/.'
  if (home === undefined || home.length === 0) {
    throw new HyperFailure('invalid-request', refusal)
  }
  const expanded = expandHome(home)
  const lexical = isAbsolute(expanded) ? expanded : resolve(expanded)
  const root = join(homedir(), '.tails-proof', 'homes')
  const fromLexical = relative(root, lexical)
  const inside =
    fromLexical.length > 0 &&
    !fromLexical.startsWith('..') &&
    !isAbsolute(fromLexical)
  if (!inside) throw new HyperFailure('invalid-request', refusal)
  const paths = (() => {
    try {
      return {
        resolved: realpathSync(lexical),
        resolvedRoot: realpathSync(root)
      }
    } catch (error) {
      throw new HyperFailure(
        'invalid-request',
        'The home folder does not exist.',
        { cause: error }
      )
    }
  })()
  const fromRoot = relative(paths.resolvedRoot, paths.resolved)
  if (
    fromRoot.length === 0 ||
    fromRoot.startsWith('..') ||
    isAbsolute(fromRoot)
  ) {
    throw new HyperFailure('invalid-request', refusal)
  }
  return lexical
}

const readyStatus = (
  name: string,
  status: Extract<ProviderStatus, { status: 'ready' | 'needs-update' }>,
  limits: AccountLimits | null = null
): string => {
  const parts = [cleanLine(name), status.status]
  if (status.version !== undefined) parts.push(cleanLine(status.version))
  if (status.plan !== null) parts.push(cleanLine(status.plan))
  if (status.email !== null) parts.push(cleanLine(status.email))
  const head = parts.join('  ')
  if (limits === null) return head
  const line = formatLimitsLine(limits, Date.now())
  if (line === null) return head
  return `${head}\n  ${line}`
}

export const formatStatus = (
  name: string,
  status: ProviderStatus,
  limits: AccountLimits | null = null
): string => {
  const label = cleanLine(name)
  switch (status.status) {
    case 'unsupported-host':
      return `${label}  not running on this system`
    case 'not-installed':
      return `${label}  not-installed`
    case 'not-signed-in':
      return [
        label,
        'not-signed-in',
        status.reason,
        ...(status.reason === 'unsupported-sign-in'
          ? [cleanLine(status.method)]
          : []),
        ...(status.version === undefined ? [] : [cleanLine(status.version)])
      ].join('  ')
    case 'ready':
      return readyStatus(name, status, limits)
    case 'needs-update':
      return [
        readyStatus(name, status, limits),
        ...status.issues.map(
          issue =>
            `  ${cleanLine(issue.component)}: ${cleanLine(issue.feature)} requires ${cleanLine(issue.requiredVersion)} (current: ${issue.currentVersion === null ? 'unknown' : cleanLine(issue.currentVersion)})`
        )
      ].join('\n')
    default:
      return unreachable(status)
  }
}

const writeStatus = (
  entry: ProviderEntry,
  status: ProviderStatus,
  json: boolean,
  limits: AccountLimits | null,
  limitsError?: string
): void => {
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ provider: entry.id, ...status, ...(limits === null ? {} : { limits }), ...(limitsError === undefined ? {} : { limitsError }) })}\n`
    )
    return
  }
  const text =
    clean(formatStatus(entry.displayName, status, limits)) +
    (limitsError === undefined ? '' : `\n  Limits: ${cleanLine(limitsError)}`)
  process.stdout.write(`${text}\n`)
}

const optionalDataDirectory = (
  value: string | undefined
): string | undefined =>
  value !== undefined || isSupportedPlatform()
    ? dataDirectoryArg(value)
    : undefined

const boundOptions = (values: {
  provider?: string
  executable?: string
  home?: string
  data?: string
}): ProviderPaths => {
  const executable = optionalValue(values.executable, 'executable')
  const home = optionalValue(values.home, 'home folder')
  const dataDirectory = optionalDataDirectory(values.data)
  if (
    values.provider === undefined &&
    (executable !== undefined || home !== undefined)
  ) {
    throw new ArgumentError(
      'Pass --provider when setting an executable or a home folder.'
    )
  }
  return {
    ...(dataDirectory === undefined ? {} : { dataDirectory }),
    ...(executable === undefined ? {} : { executable }),
    ...(home === undefined ? {} : { home })
  }
}

const entriesFor = (
  providerId: string | undefined
): readonly ProviderEntry[] =>
  providerId === undefined ? builtInProviders : [requireProvider(providerId)]

const providerFlagOptions = {
  data: { type: 'string' as const },
  executable: { type: 'string' as const },
  home: { type: 'string' as const },
  help: { type: 'boolean' as const, short: 'h' },
  verbose: { type: 'boolean' as const }
}

const runOne = async (
  entry: ProviderEntry,
  options: ProviderPaths,
  work: (provider: Provider, signal: AbortSignal) => Promise<void>
): Promise<void> => {
  const provider = openProvider(entry, options)
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    await work(provider, controller.signal)
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    await provider.close()
  }
}

const runOpened = async (
  entries: readonly ProviderEntry[],
  options: ProviderPaths,
  work: (
    opened: readonly { entry: ProviderEntry; provider: Provider }[],
    signal: AbortSignal
  ) => Promise<void>
): Promise<void> => {
  const opened: { entry: ProviderEntry; provider: Provider }[] = []
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    for (const entry of entries) {
      opened.push({ entry, provider: openProvider(entry, options) })
    }
    await work(opened, controller.signal)
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    for (const item of opened) await item.provider.close()
  }
}

export const runStatus = async (args: readonly string[]): Promise<void> => {
  const { values } = parseArguments({
    args: [...args],
    options: {
      ...providerFlagOptions,
      provider: { type: 'string' },
      json: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: false
  })
  if (values.help === true) {
    process.stdout.write(statusHelp)
    return
  }
  const options = boundOptions(values)
  await runOpened(
    entriesFor(values.provider),
    options,
    async (opened, signal) => {
      for (const item of opened) {
        const status = await readProviderStatus(item.provider, signal)
        let limits: AccountLimits | null = null
        let limitsError: string | undefined
        if (
          ProviderStatus.isSignedIn(status) &&
          item.provider.account.limits !== null
        ) {
          try {
            limits = await readProviderLimits(item.provider, signal)
          } catch (error) {
            if (signal.aborted) throw error
            limitsError = error instanceof Error ? error.message : String(error)
          }
        }
        writeStatus(
          item.entry,
          status,
          values.json === true,
          limits,
          limitsError
        )
      }
    }
  )
}

const providerName = (positionals: readonly string[]): ProviderEntry => {
  const name = positionals[0]
  if (name === undefined || positionals.length !== 1) {
    throw new ArgumentError('A provider is required.')
  }
  return requireProvider(name)
}

// `openUrl` could not reach a browser, as opposed to refusing the link.
const browserUnavailable = (error: unknown): error is HyperFailure =>
  error instanceof HyperFailure && error.kind === 'other'

type SetupInput = SetupLane['inputs'][number]

/** The first input the lane's vendor asks for after the link, if any. */
const afterLinkInput = async (
  provider: Provider,
  laneId: string | undefined,
  signal: AbortSignal
): Promise<SetupInput | undefined> => {
  const { lanes, defaultLane } = (await provider.setup.read(signal)).signIn
  const lane = lanes.find(item => item.id === (laneId ?? defaultLane))
  return lane?.inputs.find(item => item.when === 'after-link')
}

/**
 * Sends each non-empty line typed on stdin to the running sign-in. A
 * line that cannot be sent is reported and reading goes on. If stdin
 * closes, the sign-in keeps waiting. Returns the function that stops reading.
 */
const readInputLines = (input: {
  label: string
  send: (line: string) => Promise<void>
}): (() => void) => {
  process.stdout.write(
    `Enter the ${cleanLine(input.label)} if asked, then press Enter.\n`
  )
  const lines = createInterface({ input: process.stdin })
  void (async () => {
    for await (const line of lines) {
      if (line.length === 0) continue
      await input.send(line).catch((error: unknown) => {
        process.stderr.write(
          `${cleanLine(error instanceof Error ? error.message : String(error))}\n`
        )
      })
    }
  })()
  return () => lines.close()
}

export const runLogin = async (args: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArguments({
    args: [...args],
    options: {
      ...providerFlagOptions,
      'no-browser': { type: 'boolean' },
      lane: { type: 'string' }
    },
    strict: true,
    allowPositionals: true
  })
  if (values.help === true) {
    process.stdout.write(loginHelp)
    return
  }
  const entry = providerName(positionals)
  // A provider without a home gets whatever was given, so it refuses it itself.
  const home = providersWithoutHome.has(entry.id)
    ? optionalValue(values.home, 'home folder')
    : proofHome(values.home)
  const executable = optionalValue(values.executable, 'executable')
  const lane = optionalValue(values.lane, 'lane')
  const dataDirectory = optionalDataDirectory(values.data)
  await runOne(
    entry,
    {
      ...(dataDirectory === undefined ? {} : { dataDirectory }),
      ...(home === undefined ? {} : { home }),
      ...(executable === undefined ? {} : { executable })
    },
    async (provider, signal) => {
      // Settles true when the last cancel could not be delivered (the
      // provider's worker already gone). The user still asked to stop, so
      // the run ends as a cancel, not with the delivery failure.
      const signIn = provider.account.signIn
      if (signIn === null)
        throw new HyperFailure(
          'provider-unavailable',
          'This provider does not support sign-in.'
        )
      let cancelUndelivered: Promise<boolean> = Promise.resolve(false)
      const onSignal = (): void => {
        cancelUndelivered = signIn.cancel().then(
          () => false,
          () => true
        )
      }
      // Ends the sign-in a refused link came from. The caller then throws
      // the refusal: that, not a failure to cancel, is what the user sees.
      const abandon = async (finished: Promise<unknown>): Promise<void> => {
        await signIn.cancel().catch(() => undefined)
        await finished.catch(() => undefined)
      }
      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)
      try {
        const started = await signIn.start({
          signal,
          ...(lane === undefined ? {} : { lane })
        })
        if (started.next === 'in-browser') {
          process.stdout.write('Continue in the browser that opened.\n')
          void started.link.then(url => {
            if (url !== null) process.stdout.write(`${cleanLine(url)}\n`)
          })
        } else {
          try {
            refuseControlCharacters(started.url)
          } catch (error) {
            await abandon(started.finished)
            throw error
          }
          process.stdout.write(`${cleanLine(started.url)}\n`)
          if (started.code !== undefined) {
            process.stdout.write(
              `Confirm this code in your browser: ${started.code}\n`
            )
          }
          process.stdout.write(
            'Waiting for you to sign in in the browser… (Ctrl-C to cancel)\n'
          )
          if (values['no-browser'] !== true) {
            // The link is already printed, so a browser that cannot be opened
            // leaves the sign-in waiting for the user to open it by hand. A
            // refused link (not a web address) ends the sign-in instead.
            try {
              openUrl(started.url)
            } catch (error) {
              if (!browserUnavailable(error)) {
                await abandon(started.finished)
                throw error
              }
              process.stdout.write(
                `Couldn't open a browser. Open the link above by hand to finish signing in. (${error.kind}: ${cleanLine(error.message)})\n`
              )
            }
          }
        }
        const input = await afterLinkInput(provider, lane, signal)
        const submit = signIn.submit
        const stopReading =
          input === undefined || submit === undefined
            ? () => undefined
            : readInputLines({
                label: input.label,
                send: line => submit.call(signIn, { [input.id]: line })
              })
        let outcome: Awaited<typeof started.finished>
        try {
          outcome = await started.finished
        } finally {
          stopReading()
        }
        process.stdout.write(
          outcome === 'signed-in'
            ? 'Signed in.\n'
            : 'The sign-in was cancelled.\n'
        )
      } catch (error) {
        if (
          (error instanceof HyperFailure && error.kind === 'cancelled') ||
          (await cancelUndelivered)
        ) {
          process.stdout.write('The sign-in was cancelled.\n')
          return
        }
        throw error
      } finally {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
      }
    }
  )
}

type SetupLane = ProviderSetup['signIn']['lanes'][number]
type SetupStep = SetupLane['steps'][number]

const stepDetail = (step: SetupStep): string => {
  if (step.kind === 'run-command') return step.command
  if (step.kind === 'open-link' || step.kind === 'sign-in-to-app') {
    return step.url ?? ''
  }
  return ''
}

const laneLines = (setup: ProviderSetup, lane: SetupLane): string[] => {
  const mark = lane.id === setup.signIn.defaultLane ? '  default' : ''
  const start = lane.start.startable
    ? 'startable'
    : `not startable  ${lane.start.reason}`
  const inputs = lane.inputs.map(input => {
    const flags = [
      input.required ? 'required' : 'optional',
      input.secret ? 'secret' : 'not secret',
      input.type,
      ...(input.when === 'after-link' ? ['after the link'] : [])
    ].join(', ')
    return `    input  ${input.id}  ${input.label}  ${flags}`
  })
  const steps = lane.steps.map(step => {
    const detail = stepDetail(step)
    const extra = detail.length === 0 ? '' : `  ${detail}`
    return `    ${step.kind}  ${step.text}${extra}`
  })
  return [
    `  ${lane.id}  ${lane.label}  ${lane.kind}  ${start}${mark}`,
    ...inputs,
    ...steps
  ]
}

const hostCommand = (
  setup: ResolvedProviderSetup
): { command: string; changes: readonly string[]; reason?: string } => {
  const offer = setup.offer
  if (!offer.offered)
    return { command: '(not offered)', changes: [], reason: offer.reason }
  return { command: offer.method.command, changes: offer.method.changes }
}

// `hyper setup` and `hyper install` read the setup of the opened provider,
// never the registry entry's: the opened provider decides what `install`
// runs (Claude, with a supported `claude` and no Agent SDK, installs only
// the SDK), so the entry's recipe can name a command that never runs.
const formatSetup = (
  entry: ProviderEntry,
  setup: ResolvedProviderSetup
): string => {
  const host = hostCommand(setup)
  const changes =
    host.changes.length === 0
      ? ['  (none for this system)']
      : host.changes.map(change => `  ${change}`)
  const notes = (setup.notes ?? []).map(note => `  ${note}`)
  return [
    `${entry.displayName}  ${entry.id}`,
    `docs  ${setup.docsUrl}`,
    `executable  ${setup.install.executable}`,
    `supported  ${setup.install.supported}`,
    ...(host.reason === undefined ? [] : [`not offered  ${host.reason}`]),
    `command  ${host.command}`,
    'changes',
    ...changes,
    ...(notes.length === 0 ? [] : ['notes', ...notes]),
    'lanes',
    ...setup.signIn.lanes.flatMap(lane => laneLines(setup, lane))
  ].join('\n')
}

const describeSetup = (entry: ProviderEntry, setup: ResolvedProviderSetup) => ({
  id: entry.id,
  displayName: entry.displayName,
  docsUrl: setup.docsUrl,
  notes: setup.notes ?? [],
  install: {
    ...setup.install,
    host: setup.offer
  },
  signIn: setup.signIn
})

const formatImmediate = (
  started: Exclude<InstallStart, { outcome: 'started' }>
): string => {
  switch (started.outcome) {
    case 'not-needed':
      return 'not-needed'
    case 'not-offered':
      return `not-offered  ${started.reason}`
    default:
      return unreachable(started)
  }
}

const formatResult = (result: InstallResult): string => {
  switch (result.outcome) {
    case 'installed':
      return 'installed'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      switch (result.reason) {
        case 'exit':
        case 'not-found-after':
          return `failed  ${result.reason}  ${result.exitCode}`
        case 'status-check':
        case 'stop-failed':
          return `failed  ${result.reason}  ${result.message}`
        case 'timeout':
        case 'spawn':
          return `failed  ${result.reason}`
        default:
          return unreachable(result)
      }
    default:
      return unreachable(result)
  }
}

const confirmInstall = async (): Promise<boolean> => {
  if (!process.stdin.isTTY) {
    throw new HyperFailure(
      'invalid-request',
      'Pass --yes to install without a prompt.'
    )
  }
  const prompts = createInterface({
    input: process.stdin,
    output: process.stdout
  })
  // Readline closes the prompt on Ctrl-C and on the end of input alike, so
  // Ctrl-C is taken as its own event first, before anything closes. The end
  // of input (Ctrl-D, or stdin closing) declines; Ctrl-C stops the command.
  const ended = { interrupted: false, closed: false }
  prompts.once('SIGINT', () => {
    ended.interrupted = true
    prompts.close()
  })
  const closed = new Promise<null>(resolve =>
    prompts.once('close', () => {
      ended.closed = true
      resolve(null)
    })
  )
  try {
    const answer = await Promise.race([
      closed,
      // A closed prompt rejects the question it was asking.
      prompts
        .question('Install with that command? [y/N] ')
        .catch((error: unknown) => {
          if (ended.closed) return null
          throw error
        })
    ])
    if (ended.interrupted)
      throw new HyperFailure('cancelled', 'Aborted with Ctrl+C')
    return answer === 'y' || answer === 'Y'
  } finally {
    prompts.close()
  }
}

// The CLI opens providers itself, not through the session manager, so it
// settles the offer here. A provider without `settleSetup` offers what its
// `setup` reads now.
const settleSetup = async (
  provider: Provider,
  signal: AbortSignal
): Promise<ResolvedProviderSetup> => provider.setup.read(signal)

export const runSetup = async (args: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArguments({
    args: [...args],
    options: {
      data: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      verbose: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: true
  })
  if (values.help === true) {
    process.stdout.write(setupHelp)
    return
  }
  if (positionals.length > 1) {
    throw new ArgumentError('Pass one provider, or none.')
  }
  const name = positionals[0]
  const entries =
    name === undefined ? builtInProviders : [requireProvider(name)]
  const dataDirectory = optionalDataDirectory(values.data)
  await runOpened(
    entries,
    dataDirectory === undefined ? {} : { dataDirectory },
    async (opened, signal) => {
      const shown = await Promise.all(
        opened.map(async item => ({
          entry: item.entry,
          setup: await settleSetup(item.provider, signal).catch(
            (error: unknown): ResolvedProviderSetup => {
              if (name !== undefined || signal.aborted) throw error
              const detail =
                error instanceof Error ? ` ${cleanLine(error.message)}` : ''
              return {
                ...item.entry.setup,
                offer: {
                  offered: false,
                  reason: `Could not determine the install offer.${detail}`
                }
              }
            }
          )
        }))
      )
      if (values.json === true) {
        const described = shown.map(item =>
          describeSetup(item.entry, item.setup)
        )
        if (opened.length === 1) {
          const one = described[0]
          if (one === undefined)
            throw new ArgumentError('A provider is required.')
          process.stdout.write(`${JSON.stringify(one)}\n`)
          return
        }
        process.stdout.write(`${JSON.stringify(described)}\n`)
        return
      }
      const text = shown.map(item => formatSetup(item.entry, item.setup))
      process.stdout.write(`${text.join('\n\n')}\n`)
    }
  )
}

const offeredCommand = (
  setup: ResolvedProviderSetup,
  started: Extract<InstallStart, { outcome: 'started' }>
): void => {
  // The user agreed to the command shown. Anything else is stopped.
  const shown = setup.offer.offered ? setup.offer.method.command : null
  if (started.run.command.method.command === shown) return
  throw new HyperFailure(
    'invalid-request',
    shown === null
      ? 'An unavailable installer started.'
      : `An installer other than the one shown started. started: ${cleanLine(started.run.command.method.command)}`
  )
}

export const runInstall = async (args: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArguments({
    args: [...args],
    options: {
      data: { type: 'string' },
      yes: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      verbose: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: true
  })
  if (values.help === true) {
    process.stdout.write(installHelp)
    return
  }
  const dataDirectory = optionalDataDirectory(values.data)
  const entry = providerName(positionals)
  await runOne(
    entry,
    dataDirectory === undefined ? {} : { dataDirectory },
    async (provider, signal) => {
      // Read once: what is shown, what the user agrees to, and what is
      // checked against the installer that starts.
      const setup = await settleSetup(provider, signal)
      const host = hostCommand(setup)
      const changes =
        host.changes.length === 0
          ? ['  (none for this system)']
          : host.changes.map(change => `  ${change}`)
      process.stdout.write(
        [
          `${entry.displayName}  ${entry.id}`,
          `command  ${host.command}`,
          'changes',
          ...changes,
          ''
        ].join('\n')
      )
      // Nothing offered runs nothing: the provider's own reason prints as the
      // result, and `install()` is never called. It checks status before the
      // offer, and for some providers that runs the vendor tool, which the
      // user never agreed to. Status is `hyper status`'s to show.
      if (!setup.offer.offered) {
        process.stdout.write(`not-offered  ${setup.offer.reason}\n`)
        return
      }
      if (values.yes !== true) {
        const accepted = await confirmInstall()
        if (!accepted) {
          process.stdout.write('Not installed.\n')
          return
        }
      }
      const running: { cancel: (() => Promise<void>) | null } = { cancel: null }
      const controller = new AbortController()
      const onSignal = (): void => {
        controller.abort()
        void running.cancel?.()
      }
      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)
      try {
        const started = await provider.setup.install({
          signal: controller.signal
        })
        if (started.outcome !== 'started') {
          process.stdout.write(`${formatImmediate(started)}\n`)
          return
        }
        running.cancel = () => started.run.cancel()
        offeredCommand(setup, started)
        for await (const event of started.run.events()) {
          switch (event.type) {
            case 'output':
              process.stdout.write(event.text)
              break
            case 'checking':
              process.stdout.write('checking\n')
              break
            case 'snapshot':
              for (const line of event.output) process.stdout.write(`${line}\n`)
              break
            default:
              return unreachable(event)
          }
        }
        process.stdout.write(`${formatResult(await started.run.result)}\n`)
      } finally {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
        await running.cancel?.()
      }
    }
  )
}

const choiceText = (option: SelectOption, choice: Choice): string => {
  const mark = choice.id === option.default ? ' (default)' : ''
  const unavailable =
    choice.unavailable === undefined
      ? ''
      : ` (unavailable: ${cleanLine(choice.unavailable.reason)})`
  const replaces =
    choice.suspends === undefined ? '' : ` (replaces ${choice.suspends})`
  return `${cleanLine(choice.id)} ${cleanLine(choice.label)}${mark}${unavailable}${replaces}`
}

const booleanText = (option: BooleanOption): string => {
  const on = option.default ? 'true (default)' : 'true'
  const off = option.default ? 'false' : 'false (default)'
  const unavailable =
    option.unavailable === undefined
      ? ''
      : ` (unavailable: ${cleanLine(option.unavailable.reason)})`
  return `${on} · ${off}${unavailable}`
}

const optionMarks = (option: Option): string => {
  const marks = [
    ...(option.apply.unset === 'send-default' ? ['[sent if unset]'] : []),
    ...(option.apply.scope === 'server' ? ['[per server]'] : []),
    ...(option.kind === 'select' && option.default === undefined
      ? ['(no default)']
      : [])
  ]
  return marks.length === 0 ? '' : ` ${marks.join(' ')}`
}

const optionLine = (option: Option): string => {
  const body =
    option.kind === 'boolean'
      ? booleanText(option)
      : option.choices.map(choice => choiceText(option, choice)).join(' · ')
  const line = `    ${cleanLine(option.id)}${optionMarks(option)}  ${body}`
  // The option's own description says what it does (for example how a
  // provider treats plan mode), so the table shows it under the choices.
  if (option.description === undefined) return line
  return `${line}\n      ${cleanLine(option.description)}`
}

/** A model's context window as the list shows it: an estimate is marked. */
export const contextLabel = (
  window: CatalogueModel['contextWindow']
): string | null => {
  if (window === null) return null
  return window.source === 'estimate'
    ? `context ~${window.tokens} (estimate)`
    : `context ${window.tokens}`
}

const modelLine = (catalogue: Catalogue, model: CatalogueModel): string => {
  const mark = model.recommended ? '*' : ' '
  const bits = [
    cleanLine(model.id),
    cleanLine(model.displayName),
    ...(model.id === catalogue.defaultModelId ? ['(default)'] : []),
    ...(model.hidden === true ? ['[hidden]'] : []),
    ...[contextLabel(model.contextWindow)].filter(label => label !== null)
  ]
  return `${mark} ${bits.join('  ')}`
}

const formatCatalogue = (catalogue: Catalogue, all: boolean): string => {
  const models = catalogue.models.filter(model => all || model.hidden !== true)
  const plan = catalogue.plan === null ? '(none)' : cleanLine(catalogue.plan)
  const planLine =
    catalogue.defaultModelId === undefined
      ? `plan  ${plan}  no default reported`
      : `plan  ${plan}`
  const blocks =
    models.length === 0
      ? ['No models.']
      : models.flatMap(model => [
          modelLine(catalogue, model),
          ...model.options.map(optionLine)
        ])
  return [planLine, ...blocks, ''].join('\n')
}

export const runModels = async (args: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArguments({
    args: [...args],
    options: {
      ...providerFlagOptions,
      all: { type: 'boolean' },
      refresh: { type: 'boolean' },
      json: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: true
  })
  if (values.help === true) {
    process.stdout.write(modelsHelp)
    return
  }
  const entry = providerName(positionals)
  const executable = optionalValue(values.executable, 'executable')
  const home = optionalValue(values.home, 'home folder')
  const dataDirectory = optionalDataDirectory(values.data)
  await runOne(
    entry,
    {
      ...(dataDirectory === undefined ? {} : { dataDirectory }),
      ...(executable === undefined ? {} : { executable }),
      ...(home === undefined ? {} : { home })
    },
    async (provider, signal) => {
      const catalogue = await provider.models.catalogue({
        signal,
        ...(values.refresh === true ? { refresh: true } : {})
      })
      process.stdout.write(
        values.json === true
          ? `${JSON.stringify(catalogue)}\n`
          : formatCatalogue(catalogue, values.all === true)
      )
    }
  )
}
