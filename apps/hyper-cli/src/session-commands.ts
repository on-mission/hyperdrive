import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  connectSessionManager,
  HyperFailure,
  type McpServer,
  type Selection,
  type ServedSessionManager,
  type SharedEntry,
  type TurnOutcome
} from '@on-mission/hyperdrive'
import {
  ArgumentError,
  dataDirectoryArg,
  expandHome,
  parseArguments
} from './arguments.js'
import {
  approveHelp,
  attachHelp,
  historyHelp,
  sendHelp,
  startHelp,
  stopHelp
} from './help.js'
import { requireProvider } from './providers.js'
import {
  breakLine,
  createPen,
  type Pen,
  renderHuman,
  renderLog,
  unreachable
} from './render.js'

type LiveStream = {
  ready: Promise<void>
  done: Promise<TurnOutcome | null>
  closed: () => boolean
  stop: () => void
}

const openStream = (input: {
  manager: ServedSessionManager
  sessionId: string
  after: string | null
  raw: boolean
  json: boolean
  until: 'any' | 'never'
  providerName: string
  pen: Pen
}): LiveStream => {
  const pen = input.pen
  const life = { ending: false, opened: false }
  const control: { stop: () => void } = { stop: () => undefined }
  const readyGate: {
    resolve: () => void
    reject: (error: Error) => void
  } = { resolve: () => undefined, reject: () => undefined }
  const doneGate: {
    resolve: (outcome: TurnOutcome | null) => void
    reject: (error: Error) => void
  } = { resolve: () => undefined, reject: () => undefined }
  const ready = new Promise<void>((resolve, reject) => {
    readyGate.resolve = resolve
    readyGate.reject = reject
  })
  const done = new Promise<TurnOutcome | null>((resolve, reject) => {
    doneGate.resolve = resolve
    doneGate.reject = reject
  })
  // One end per stream: the turn finished, the stream failed, or the
  // caller detached, leaving the session running. Only a detach resolves null.
  const finish = (
    end:
      | { kind: 'ended'; outcome: TurnOutcome }
      | { kind: 'failed'; error: Error }
      | { kind: 'detached' }
  ): void => {
    if (!life.opened) {
      life.opened = true
      if (end.kind === 'failed') readyGate.reject(end.error)
      else readyGate.resolve()
    }
    if (life.ending) return
    life.ending = true
    control.stop()
    switch (end.kind) {
      case 'ended':
        doneGate.resolve(end.outcome)
        return
      case 'failed':
        doneGate.reject(end.error)
        return
      case 'detached':
        doneGate.resolve(null)
        return
      default:
        unreachable(end)
    }
  }
  const onSignal = (): void => {
    if (life.ending) return
    process.stdout.write('Detached. The session is still running.\n')
    finish({ kind: 'detached' })
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  const closed = (async (): Promise<void> => {
    try {
      control.stop = await input.manager.subscribe(
        {
          sessionId: input.sessionId,
          after: input.after,
          ...(input.raw ? { raw: true } : {}),
          onDrop: drop => {
            if (life.ending) return
            finish({
              kind: 'failed',
              error: new HyperFailure(
                'hyper-unavailable',
                'The session stream closed.',
                { cause: drop.reason }
              )
            })
          }
        },
        entry => {
          if (life.ending) return
          writeEntry(input.json, pen, entry, input.providerName)
          if (input.until === 'any' && entry.type === 'turn.completed') {
            breakLine(pen)
            finish({ kind: 'ended', outcome: entry.outcome })
          }
        }
      )
      if (!life.opened) {
        life.opened = true
        readyGate.resolve()
      }
      await done
    } catch (thrown) {
      // A thrown value that is not an Error carries nothing to report.
      const error =
        thrown instanceof Error
          ? thrown
          : new HyperFailure('hyper-unavailable', 'The session stream closed.')
      finish({ kind: 'failed', error })
      throw error
    } finally {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      life.ending = true
      control.stop()
    }
  })()
  void closed.catch(() => undefined)
  return {
    ready,
    done,
    closed: () => life.ending,
    stop: () => {
      finish({ kind: 'detached' })
    }
  }
}

const streamSession = async (input: {
  manager: ServedSessionManager
  sessionId: string
  after: string | null
  raw: boolean
  json: boolean
  until: 'any' | 'never'
}): Promise<TurnOutcome | null> => {
  const record = await input.manager.getSession({ sessionId: input.sessionId })
  if (record.provider === undefined)
    throw new HyperFailure('hyper-unavailable', record.failure.message, {
      sessionId: record.sessionId
    })
  const providerName = requireProvider(record.provider).displayName
  const pen = createPen()
  // The part already in the log is read back first and shown as a log:
  // each completed reply once. The live stream picks up after it.
  const caughtUp = input.json
    ? null
    : await readAfter(input.manager, input.sessionId, input.after, input.raw)
  if (caughtUp !== null) {
    renderLog(pen, caughtUp, providerName)
    // The first completion ends the stream, as on the live path.
    const completed = caughtUp.find(entry => entry.type === 'turn.completed')
    if (input.until === 'any' && completed?.type === 'turn.completed') {
      breakLine(pen)
      return completed.outcome
    }
  }
  const stream = openStream({
    ...input,
    after: caughtUp?.at(-1)?.id ?? input.after,
    providerName,
    pen
  })
  const settled = stream.done.then(
    () => undefined,
    () => undefined
  )
  try {
    await stream.ready
    return await stream.done
  } finally {
    stream.stop()
    await settled
  }
}

// The log's entries after `after` (every entry when it is null), as it
// stood when the read began. None when `after` is not in the log: the
// subscription then reports that itself.
const readAfter = async (
  manager: ServedSessionManager,
  sessionId: string,
  after: string | null,
  raw: boolean
): Promise<SharedEntry[]> => {
  const read: { found: boolean; entries: SharedEntry[] } = {
    found: after === null,
    entries: []
  }
  await manager.read({ sessionId, ...(raw ? { raw: true } : {}) }, entry => {
    if (read.found) {
      read.entries.push(entry)
      return
    }
    if (entry.id === after) read.found = true
  })
  return read.entries
}

const writeEntry = (
  json: boolean,
  pen: Pen,
  entry: SharedEntry,
  providerName: string
): void => {
  if (json) {
    process.stdout.write(`${JSON.stringify(entry)}\n`)
    return
  }
  renderHuman(pen, entry, providerName)
}

const approveTarget = (
  positionals: readonly string[]
): { sessionId: string; approvalId: string; choiceId: string } => {
  const sessionId = positionals[0]
  const approvalId = positionals[1]
  const choiceId = positionals[2]
  if (
    sessionId === undefined ||
    approvalId === undefined ||
    choiceId === undefined ||
    positionals.length !== 3
  ) {
    throw new ArgumentError(
      'A session, an approval, and a choice are required.'
    )
  }
  if (
    sessionId.startsWith('-') ||
    approvalId.startsWith('-') ||
    choiceId.startsWith('-')
  ) {
    throw new ArgumentError('The arguments are not valid.')
  }
  return { sessionId, approvalId, choiceId }
}

const requireSession = (positionals: readonly string[]): string => {
  const sessionId = positionals[0]
  if (sessionId === undefined || positionals.length !== 1) {
    throw new ArgumentError('A session id is required.')
  }
  if (sessionId.startsWith('-')) {
    throw new ArgumentError('The arguments are not valid.')
  }
  return sessionId
}

const providerAndText = (
  positionals: readonly string[]
): { provider: string; text: string } => {
  const provider = positionals[0]
  if (provider === undefined) {
    throw new ArgumentError('A provider is required.')
  }
  requireProvider(provider)
  const text = positionals.slice(1).join(' ').trim()
  if (text.length === 0) throw new ArgumentError('A message is required.')
  return { provider, text }
}

const sessionAndText = (
  positionals: readonly string[]
): { sessionId: string; text: string } => {
  const sessionId = positionals[0]
  if (sessionId === undefined || sessionId.startsWith('-')) {
    throw new ArgumentError('A session id is required.')
  }
  const text = positionals.slice(1).join(' ').trim()
  if (text.length === 0) throw new ArgumentError('A message is required.')
  return { sessionId, text }
}

const readSettings = (
  values: readonly string[] | undefined
): NonNullable<Selection['settings']> | undefined => {
  if (values === undefined || values.length === 0) return undefined
  const pairs = values.map((raw): [string, string | boolean] => {
    const splitAt = raw.indexOf('=')
    if (splitAt <= 0 || splitAt === raw.length - 1) {
      throw new ArgumentError('A setting must be given as option=choice.')
    }
    const key = raw.slice(0, splitAt)
    const value = raw.slice(splitAt + 1)
    const parsed = value === 'true' ? true : value === 'false' ? false : value
    return [key, parsed]
  })
  return Object.fromEntries(pairs)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isText = (value: unknown): value is string => typeof value === 'string'

const isTextRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every(isText)

// JSON from the command line, or null when it is not JSON at all.
const parseJson = (text: string): { value: unknown } | null => {
  try {
    return { value: JSON.parse(text) }
  } catch {
    return null
  }
}

const readMcpServers = (values: readonly string[] | undefined): McpServer[] => {
  if (values === undefined) return []
  const servers: McpServer[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const splitAt = raw.indexOf('=')
    if (splitAt <= 0 || splitAt === raw.length - 1) {
      throw new ArgumentError('An MCP server must be given as name=json.')
    }
    const name = raw.slice(0, splitAt)
    const read = parseJson(raw.slice(splitAt + 1))
    if (read === null) {
      throw new ArgumentError('The MCP server JSON could not be read.')
    }
    const parsed = read.value
    if (!isRecord(parsed)) {
      throw new ArgumentError(
        'The MCP server does not match the expected shape.'
      )
    }
    const { command, args = [], env = null } = parsed
    if (
      typeof command !== 'string' ||
      !(Array.isArray(args) && args.every(isText)) ||
      !(env === null || isTextRecord(env))
    ) {
      throw new ArgumentError(
        'The MCP server does not match the expected shape.'
      )
    }
    if (seen.has(name)) {
      throw new ArgumentError('That MCP server was given twice.')
    }
    seen.add(name)
    servers.push({ name, command, args, env })
  }
  return servers
}

const readPrompt = async (path: string): Promise<string> => {
  try {
    return await readFile(expandHome(path), 'utf8')
  } catch (error) {
    // The errno code says why (ENOENT, EACCES, EISDIR) without the path.
    const code =
      error instanceof Error &&
      'code' in error &&
      typeof error.code === 'string'
        ? error.code
        : 'unknown'
    throw new ArgumentError(
      `The system prompt file could not be read (${code}).`
    )
  }
}

type SendRoute = Awaited<ReturnType<ServedSessionManager['send']>>

type StopResult = Awaited<ReturnType<ServedSessionManager['stop']>>

const sendRouteWords = (route: SendRoute): string => {
  switch (route) {
    case 'queued':
      return 'Queued the message.'
    case 'answered':
      return 'Answered the question.'
    case 'steered':
      return 'Steered the turn.'
    case 'handed-over':
      return 'Handed over the message.'
    case 'started':
      return 'Started a turn.'
    default:
      return unreachable(route)
  }
}

const stopResultWords = (result: StopResult): string => {
  switch (result) {
    case 'stopped':
      return 'Stopped.'
    case 'idle':
      return 'The session was idle; nothing to stop.'
    default:
      return unreachable(result)
  }
}

const lastEvent = async (
  manager: ServedSessionManager,
  sessionId: string
): Promise<string | null> => {
  const last: { id: string | null } = { id: null }
  await manager.read({ sessionId }, entry => {
    last.id = entry.id
  })
  return last.id
}

export const runStart = async (args: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArguments({
    args: [...args],
    options: {
      folder: { type: 'string' },
      model: { type: 'string' },
      set: { type: 'string', multiple: true },
      'append-system-prompt': { type: 'string' },
      mcp: { type: 'string', multiple: true },
      data: { type: 'string' },
      detach: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      verbose: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: true
  })
  if (values.help === true) {
    process.stdout.write(startHelp)
    return
  }
  const { provider, text } = providerAndText(positionals)
  const folder = values.folder
  if (folder === undefined || folder.length === 0) {
    throw new ArgumentError('A folder is required.')
  }
  const mcpServers = readMcpServers(values.mcp)
  const settings = readSettings(values.set)
  const manager = await connectSessionManager({
    dataDirectory: dataDirectoryArg(values.data)
  })
  const catalogue = await manager.listCatalogue({ provider })
  const model =
    values.model ??
    catalogue.defaultModelId ??
    catalogue.models.find(item => item.hidden !== true)?.id
  if (model === undefined || model.length === 0) {
    throw new HyperFailure(
      'provider-unavailable',
      'The provider did not report a model.',
      { provider }
    )
  }
  const promptFile = values['append-system-prompt']
  const appendSystemPrompt =
    promptFile === undefined ? undefined : await readPrompt(promptFile)
  const fields = {
    provider,
    folder: expandHome(folder),
    model,
    prompt: text,
    ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
    ...(mcpServers.length === 0 ? {} : { mcpServers })
  }
  const started = await manager.startSession({
    ...fields,
    ...(settings === undefined ? {} : { settings })
  })
  if (values.json === true) {
    process.stdout.write(
      `${JSON.stringify({ sessionId: started.sessionId })}\n`
    )
  } else {
    process.stdout.write(`session ${started.sessionId}\n`)
  }
  if (values.detach === true) return
  const outcome = await streamSession({
    manager,
    sessionId: started.sessionId,
    after: null,
    raw: false,
    json: values.json === true,
    until: 'any'
  })
  if (outcome === 'failed') process.exitCode = 1
}

export const runSend = async (args: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArguments({
    args: [...args],
    options: {
      data: { type: 'string' },
      now: { type: 'boolean' },
      attach: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      verbose: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: true
  })
  if (values.help === true) {
    process.stdout.write(sendHelp)
    return
  }
  const { sessionId, text } = sessionAndText(positionals)
  const manager = await connectSessionManager({
    dataDirectory: dataDirectoryArg(values.data)
  })
  const message = {
    sessionId,
    prompt: text,
    commandId: randomUUID(),
    ...(values.now === true ? { queue: false } : {})
  }
  // The manager decides the route; the CLI only reports the one it took.
  const printRoute = (route: SendRoute): void => {
    process.stdout.write(
      values.json === true
        ? `${JSON.stringify({ action: route })}\n`
        : `${sendRouteWords(route)}\n`
    )
  }
  if (values.attach !== true) {
    printRoute(await manager.send(message))
    return
  }
  const record = await manager.getSession({ sessionId })
  if (record.provider === undefined)
    throw new HyperFailure('hyper-unavailable', record.failure.message, {
      sessionId: record.sessionId
    })
  const stream = openStream({
    manager,
    sessionId,
    after: await lastEvent(manager, sessionId),
    raw: false,
    json: values.json === true,
    until: 'any',
    providerName: requireProvider(record.provider).displayName,
    pen: createPen()
  })
  const settled = stream.done.then(
    () => undefined,
    () => undefined
  )
  try {
    await stream.ready
    // Ctrl-C resolves ready by detaching. Do not start the turn after that.
    if (stream.closed()) return
    printRoute(await manager.send(message))
    if ((await stream.done) === 'failed') process.exitCode = 1
  } finally {
    stream.stop()
    await settled
  }
}

export const runStop = async (args: readonly string[]): Promise<void> => {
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
    process.stdout.write(stopHelp)
    return
  }
  const sessionId = requireSession(positionals)
  const manager = await connectSessionManager({
    dataDirectory: dataDirectoryArg(values.data)
  })
  const result = await manager.stop({ sessionId, commandId: randomUUID() })
  process.stdout.write(
    values.json === true
      ? `${JSON.stringify({ action: result })}\n`
      : `${stopResultWords(result)}\n`
  )
}

export const runApprove = async (args: readonly string[]): Promise<void> => {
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
    process.stdout.write(approveHelp)
    return
  }
  const { sessionId, approvalId, choiceId } = approveTarget(positionals)
  const manager = await connectSessionManager({
    dataDirectory: dataDirectoryArg(values.data)
  })
  const answer = await manager.answerApproval({
    sessionId,
    approvalId,
    choiceId,
    commandId: randomUUID()
  })
  process.stdout.write(
    values.json === true ? `${JSON.stringify(answer)}\n` : `${answer.outcome}\n`
  )
}

export const runAttach = async (args: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArguments({
    args: [...args],
    options: {
      data: { type: 'string' },
      after: { type: 'string' },
      raw: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      verbose: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: true
  })
  if (values.help === true) {
    process.stdout.write(attachHelp)
    return
  }
  const sessionId = requireSession(positionals)
  const after = values.after
  if (after !== undefined && after.length === 0) {
    throw new ArgumentError('The event id is not valid.')
  }
  const manager = await connectSessionManager({
    dataDirectory: dataDirectoryArg(values.data)
  })
  await streamSession({
    manager,
    sessionId,
    after: after ?? null,
    raw: values.raw === true,
    json: values.json === true,
    until: 'never'
  })
}

export const runHistory = async (args: readonly string[]): Promise<void> => {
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
    process.stdout.write(historyHelp)
    return
  }
  const sessionId = requireSession(positionals)
  const manager = await connectSessionManager({
    dataDirectory: dataDirectoryArg(values.data)
  })
  const record = await manager.getSession({ sessionId })
  if (record.provider === undefined)
    throw new HyperFailure('hyper-unavailable', record.failure.message, {
      sessionId: record.sessionId
    })
  const providerName = requireProvider(record.provider).displayName
  if (values.json === true) {
    await manager.read({ sessionId }, entry => {
      process.stdout.write(`${JSON.stringify(entry)}\n`)
    })
    return
  }
  const pen = createPen()
  const entries: SharedEntry[] = []
  await manager.read({ sessionId }, entry => {
    entries.push(entry)
  })
  renderLog(pen, entries, providerName)
  breakLine(pen)
}
