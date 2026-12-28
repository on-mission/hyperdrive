import {
  applyProjection,
  emptyProjection,
  type Projection,
  type SharedEntry,
  type StoredPlan,
  windowUsedPercent
} from '@on-mission/hyperdrive'

export type Pen = {
  hanging: boolean
  // What wrote the current line: a reply or reasoning item, a tool's
  // output, or null for a line of its own. Another writer starts on a new
  // line, so a tool's output never runs into the reply after it.
  writer: string | null
  color: boolean
  printed: Map<string, string>
  // A reply or reasoning item. 'deltas' means some of its body was drawn
  // from deltas. 'done' means that body is finished, so a completion or a
  // later delta must not draw it again.
  stream: Map<string, 'deltas' | 'done'>
  lastUser: string | null
  sawOutput: Set<string>
  toolLine: Map<string, { start: boolean }>
  // Latest usage line for a turn. Printed once that turn completes, and
  // again after that only when a later usage for the same turn changes it.
  usageHeld: Map<string, string>
  usageShown: Map<string, string>
  closedTurns: Set<string>
  projection: Projection
  labels: Map<string, NonNullable<TextEntry['label']>>
}

// The projection is one session's, seeded from its record.
export const createPen = (
  session: Parameters<typeof emptyProjection>[0]
): Pen => ({
  hanging: false,
  writer: null,
  // Node's color depth honours NO_COLOR, NODE_DISABLE_COLORS, FORCE_COLOR
  // and TERM=dumb.
  color: process.stdout.isTTY === true && process.stdout.hasColors(),
  printed: new Map(),
  stream: new Map(),
  lastUser: null,
  sawOutput: new Set(),
  toolLine: new Map(),
  usageHeld: new Map(),
  usageShown: new Map(),
  closedTurns: new Set(),
  projection: emptyProjection(session),
  labels: new Map()
})

// C0 controls except \n and \t, DEL, and C1: Unicode's Cc category is
// exactly U+0000–U+001F and U+007F–U+009F. Provider text could otherwise
// move the cursor, retitle the terminal or forge Hyper's own paint.
const controlCharacters = /[^\P{Cc}\n\t]/gu

/** Provider or vendor text made safe to write, before Hyper paints it. */
export const clean = (text: string): string =>
  text.replace(controlCharacters, '')

// A single-line vendor field. Newline, carriage return and tab are
// controls here too: they would otherwise print a fake Hyper line.
const lineControlCharacters = /\p{Cc}/gu
const ansiControlSequence = new RegExp(
  String.fromCharCode(27) + String.raw`\[[0-?]*[ -/]*[@-~]`,
  'gu'
)

/** One vendor field that must stay on a single Hyper line. */
export const cleanLine = (text: string): string =>
  text.replace(ansiControlSequence, '').replace(lineControlCharacters, '')

const writeText = (pen: Pen, text: string, writer: string | null): void => {
  if (text.length === 0) return
  process.stdout.write(text)
  pen.hanging = !text.endsWith('\n')
  pen.writer = writer
}

export const breakLine = (pen: Pen): void => {
  if (!pen.hanging) return
  process.stdout.write('\n')
  pen.hanging = false
}

// Starts a new line when someone else wrote the line the cursor is on.
const takeLine = (pen: Pen, writer: string): void => {
  if (pen.writer === writer) return
  breakLine(pen)
}

const paint = (pen: Pen, text: string): string =>
  pen.color ? `\u001b[2m${text}\u001b[22m` : text

const plain = (text: string): string => text

// itemId is the item. A helper's body with no itemId is keyed by helperId,
// so two helpers do not share one stream. The kind keeps text and
// reasoning apart when a provider reuses an id.
const streamKey = (entry: SharedEntry, kind: 'text' | 'reasoning'): string =>
  `${kind}:${entry.itemId ?? entry.helperId ?? kind}`

const appendStream = (
  pen: Pen,
  key: string,
  text: string,
  prefix: string,
  display: (value: string) => string
): void => {
  if (text.length === 0) return
  const already = pen.printed.get(key) ?? ''
  takeLine(pen, key)
  const head = already.length === 0 ? prefix : ''
  writeText(pen, `${head}${display(text)}`, key)
  pen.printed.set(key, `${already}${text}`)
}

const writeDelta = (
  pen: Pen,
  key: string,
  text: string,
  prefix: string,
  display: (value: string) => string
): void => {
  if (text.length === 0) return
  if (pen.stream.get(key) === 'done') return
  appendStream(pen, key, text, prefix, display)
  pen.stream.set(key, 'deltas')
}

// The completion is the body only when no delta of this item was drawn.
// Deltas already on screen are the body; the completion must not repeat it.
const writeDone = (
  pen: Pen,
  key: string,
  text: string,
  prefix: string,
  display: (value: string) => string
): void => {
  const state = pen.stream.get(key)
  if (state === 'deltas' || state === 'done') {
    pen.stream.set(key, 'done')
    return
  }
  if (text.length === 0) return
  pen.stream.set(key, 'done')
  pen.printed.set(key, text)
  takeLine(pen, key)
  writeText(pen, `${prefix}${display(text)}`, key)
}

const writeIndented = (pen: Pen, toolId: string, text: string): void => {
  const writer = `tool:${toolId}`
  const line = pen.toolLine.get(toolId) ?? { start: true }
  pen.toolLine.set(toolId, line)
  if (pen.writer !== writer && pen.hanging) {
    breakLine(pen)
    line.start = true
  }
  const parts = text.split('\n')
  const chunks: string[] = []
  for (const [index, part] of parts.entries()) {
    const last = index === parts.length - 1
    if (line.start && (part.length > 0 || !last)) chunks.push('  ')
    chunks.push(part)
    if (!last) {
      chunks.push('\n')
      line.start = true
      continue
    }
    line.start = part.length === 0
  }
  writeText(pen, chunks.join(''), writer)
}

const toolHeader = (
  entry: Extract<SharedEntry, { type: 'tool.started' }>
): string => {
  switch (entry.kind) {
    case 'command':
      return `$ ${clean(entry.input)}`
    case 'file-change':
      return `✎ ${clean(entry.input)}`
    case 'web-search':
      return `🔎 ${clean(entry.input)}`
    case 'mcp':
    case 'host':
    case 'other':
      return `${clean(entry.name)} ${clean(entry.input)}`.trim()
    default:
      return unreachable(entry)
  }
}

const providerError = (providerName: string, message: string): string =>
  `${cleanLine(providerName)} error: ${clean(message)}`

const turnWords = (
  entry: Extract<SharedEntry, { type: 'turn.completed' }>,
  providerName: string
): string => {
  switch (entry.outcome) {
    case 'completed':
      return 'Done.'
    case 'stopped':
      return 'Stopped.'
    case 'interrupted':
      return 'Interrupted.'
    case 'failed':
      return [
        'turn.completed',
        'failed',
        entry.failure?.kind,
        entry.failure?.vendorCode,
        providerError(providerName, cleanLine(entry.error)),
        entry.failure?.message === null ||
        entry.failure?.message === undefined ||
        entry.failure.message === entry.error
          ? undefined
          : providerError(providerName, cleanLine(entry.failure.message))
      ]
        .filter((word): word is string => word !== null && word !== undefined)
        .map(cleanLine)
        .join('  ')
    default:
      return unreachable(entry)
  }
}

/** Ends a switch that handles every member of a union. */
export const unreachable = (value: never): never => {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`)
}

type UsageEntry = Extract<SharedEntry, { type: 'usage' }>
type LimitsEntry = Extract<SharedEntry, { type: 'limits' }>
type LimitWindow = LimitsEntry['windows'][number]

const count = (value: number): string => value.toLocaleString('en-US')

const monthName = new Intl.DateTimeFormat('en-US', { month: 'short' })

export const shortInstant = (epochMs: number): string => {
  const date = new Date(epochMs)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${monthName.format(date)} ${date.getDate()} ${hours}:${minutes}`
}

const marked = (label: string, value: number | null): string | null =>
  value === null || value === 0 ? null : `${label} ${count(value)}`

const clause = (
  head: string | null,
  notes: readonly (string | null)[]
): string | null => {
  const extra = notes.filter((part): part is string => part !== null)
  if (head === null) return extra.length === 0 ? null : extra.join(', ')
  if (extra.length === 0) return head
  return `${head} (${extra.join(', ')})`
}

const inputClause = (tokens: UsageEntry['tokens']): string | null =>
  clause(tokens.input === null ? null : `in ${count(tokens.input)}`, [
    marked('cached', tokens.cachedRead),
    marked('creation', tokens.cacheCreation)
  ])

const outputClause = (tokens: UsageEntry['tokens']): string | null =>
  clause(tokens.output === null ? null : `out ${count(tokens.output)}`, [
    marked('reasoning', tokens.reasoning)
  ])

const totalClause = (tokens: UsageEntry['tokens']): string | null => {
  if (tokens.input !== null || tokens.output !== null) return null
  if (tokens.total === null) return null
  return `total ${count(tokens.total)}`
}

/**
 * API list price. An estimate is marked; a vendor figure is not. Neither
 * is what a subscription user owes.
 */
const costClause = (entry: UsageEntry): string | null => {
  if (entry.cost === null) return null
  const amount = `$${entry.cost.usd.toFixed(4)}`
  switch (entry.cost.source) {
    case 'estimate':
      return `~${amount} (estimated, API price)`
    case 'vendor':
      return `${amount} (API price)`
    default:
      return unreachable(entry.cost.source)
  }
}

const contextClause = (context: UsageEntry['context']): string | null => {
  const { used, limit } = context
  if (used === null && limit === null) return null
  if (used !== null && limit !== null) {
    return `context (last call) ${count(used)} / ${count(limit)}`
  }
  if (used !== null) return `context (last call) ${count(used)}`
  if (limit === null) return null
  return `context limit ${count(limit)}`
}

/**
 * How the CLI shows a model: Family Version with the vendor id beside it
 * (`Carbon 4 (gemini-4-carbon-high)`), so variants stay apart; else the
 * vendor id. Hyper gives only the facts.
 */
export const modelText = (name: {
  id: string
  maker: string
  family: string | null
  version: string | null
}): string =>
  name.version === null
    ? name.id
    : `${name.family ?? name.maker} ${name.version} (${name.id})`

/** The human usage footer. Null when every shown part is null. */
export const formatUsageLine = (entry: UsageEntry): string | null => {
  const shown =
    entry.modelName === undefined || entry.modelName === null
      ? entry.model
      : modelText(entry.modelName)
  const model = shown === null ? null : cleanLine(shown)
  const parts = [
    model,
    inputClause(entry.tokens),
    outputClause(entry.tokens),
    totalClause(entry.tokens),
    costClause(entry),
    contextClause(entry.context)
  ].filter((part): part is string => part !== null)
  if (parts.length === 0) return null
  return `Tokens: ${parts.join(' · ')}`
}

/**
 * Display only. The event keeps the exact percent. At most one decimal,
 * and not capped, so 130 stays 130 and a binary 56.999… prints as 57.
 */
const shownPercent = (used: number): string => {
  const rounded = Math.round(used * 10) / 10
  if (Number.isInteger(rounded)) return String(rounded)
  return rounded.toFixed(1)
}

const windowSegment = (window: LimitWindow, now: number): string => {
  const used = windowUsedPercent(window, now)
  const name = cleanLine(window.name)
  const head = used === null ? name : `${name} ${shownPercent(used)}% used`
  const status =
    window.status === null || window.status === window.name
      ? null
      : cleanLine(window.status)
  const rest = [
    window.windowMinutes === null ? null : `${count(window.windowMinutes)}m`,
    status,
    window.resetsAt === null || window.resetsAt <= now
      ? null
      : `resets ${shortInstant(window.resetsAt)}`
  ].filter((part): part is string => part !== null)
  return [head, ...rest].join(' · ')
}

/** How old a window is, once it is older than a minute. */
const snapshotAge = (fetchedAt: number, now: number): string | null => {
  const ageMs = now - fetchedAt
  if (ageMs <= 60_000) return null
  const minutes = Math.floor(ageMs / 60_000)
  if (minutes < 60) return `${String(minutes)}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${String(hours)}h ago`
  return `${String(Math.floor(hours / 24))}d ago`
}

/** Oldest window read. One age for the line, from that window. */
const oldestFetchedAt = (windows: readonly LimitWindow[]): number | null => {
  if (windows.length === 0) return null
  return Math.min(...windows.map(window => window.fetchedAt))
}

/** The human limits line. Shared by session events and `hyper status`. */
export const formatLimitsLine = (
  limits: Pick<LimitsEntry, 'plan' | 'windows' | 'credits'>,
  now: number
): string | null => {
  if (
    limits.plan === null &&
    limits.windows.length === 0 &&
    limits.credits == null
  )
    return null
  const plan = limits.plan === null ? null : cleanLine(limits.plan)
  const label = plan === null ? 'Limits' : `Limits (${plan})`
  const segments = limits.windows.map(window => windowSegment(window, now))
  if (limits.credits != null) {
    const credits = limits.credits
    const details = [
      credits.available === null
        ? null
        : credits.available
          ? 'available'
          : 'unavailable',
      credits.unlimited === null
        ? null
        : credits.unlimited
          ? 'unlimited'
          : 'not unlimited',
      credits.balance === null ? null : `balance ${cleanLine(credits.balance)}`
    ].filter((part): part is string => part !== null)
    segments.push(
      details.length === 0
        ? 'Credits: unknown'
        : `Credits: ${details.join(' · ')}`
    )
  }
  const body =
    segments.length === 0 ? label : `${label}: ${segments.join(' · ')}`
  const fetchedTimes = [
    oldestFetchedAt(limits.windows),
    limits.credits?.fetchedAt ?? null
  ].filter((value): value is number => value !== null)
  const fetchedAt = fetchedTimes.length === 0 ? null : Math.min(...fetchedTimes)
  const age = fetchedAt === null ? null : snapshotAge(fetchedAt, now)
  if (age === null) return body
  return `${body} · snapshot ${age}`
}

const writeHeldUsage = (pen: Pen, turnId: string): void => {
  const line = pen.usageHeld.get(turnId)
  if (line === undefined || pen.usageShown.get(turnId) === line) return
  breakLine(pen)
  writeText(pen, `${line}\n`, null)
  pen.usageShown.set(turnId, line)
}

const writeUsage = (pen: Pen, entry: UsageEntry): void => {
  const line = formatUsageLine(entry)
  if (line === null) {
    pen.usageHeld.delete(entry.turnId)
    return
  }
  pen.usageHeld.set(entry.turnId, line)
  if (!pen.closedTurns.has(entry.turnId)) return
  writeHeldUsage(pen, entry.turnId)
}

type ToolCompleted = Extract<SharedEntry, { type: 'tool.completed' }>
type FileChange = NonNullable<ToolCompleted['changes']>[number]
type SearchHit = NonNullable<ToolCompleted['hits']>[number]
type ImageRef = NonNullable<ToolCompleted['images']>[number]
type ResourceRef = NonNullable<ToolCompleted['resources']>[number]
type PlanEntry = Extract<SharedEntry, { type: 'plan' }>
type TextEntry = Extract<SharedEntry, { type: 'text.delta' | 'text.completed' }>

const diffHead = (diff: string): string => {
  const line = diff.split('\n').find(part => part.length > 0) ?? ''
  const cleaned = cleanLine(line)
  return cleaned.length <= 80 ? cleaned : `${cleaned.slice(0, 80)}…`
}

const changeLine = (change: FileChange): string => {
  const move =
    change.kind === 'update' && change.moveTo !== undefined
      ? ` → ${cleanLine(change.moveTo)}`
      : ''
  const counts = [
    change.additions === undefined ? null : `+${change.additions}`,
    change.deletions === undefined ? null : `-${change.deletions}`
  ].filter((part): part is string => part !== null)
  const detail =
    counts.length > 0
      ? ` ${counts.join(' ')}`
      : change.diff === undefined
        ? ''
        : ` ${diffHead(change.diff)}`
  return `  ${cleanLine(change.path)} ${change.kind}${move}${detail}\n`
}

const hitLine = (hit: SearchHit): string | null => {
  const title = hit.title === undefined ? '' : cleanLine(hit.title)
  const url = hit.url === undefined ? '' : cleanLine(hit.url)
  const head = [title, url].filter(part => part.length > 0).join(' ')
  const snippet = hit.snippet === undefined ? '' : cleanLine(hit.snippet)
  const body = head.length > 0 ? head : snippet.slice(0, 80)
  if (body.length === 0) return null
  return `  ${body}\n`
}

const imageLine = (image: ImageRef): string | null => {
  if (image.path !== undefined && image.path.length > 0) {
    return `  ${cleanLine(image.path)}\n`
  }
  if (image.url !== undefined && image.url.length > 0) {
    return `  ${cleanLine(image.url)}\n`
  }
  return null
}

const resourceLine = (resource: ResourceRef): string => {
  const name = resource.name ?? resource.title
  const suffix = name === undefined ? '' : ` ${cleanLine(name)}`
  return `  ${cleanLine(resource.uri)}${suffix}\n`
}

const writeToolDetails = (pen: Pen, entry: ToolCompleted): void => {
  const lines = [
    ...(entry.changes ?? []).map(changeLine),
    ...(entry.hits ?? []).map(hitLine),
    ...(entry.images ?? []).map(imageLine),
    ...(entry.resources ?? []).map(resourceLine)
  ].filter((line): line is string => line !== null)
  if (lines.length === 0) return
  breakLine(pen)
  writeText(pen, lines.join(''), null)
}

const noteLabel = (pen: Pen, entry: TextEntry): void => {
  if (entry.label === undefined) return
  const key = streamKey(entry, 'text')
  if (pen.labels.get(key) === entry.label) return
  pen.labels.set(key, entry.label)
  breakLine(pen)
  writeText(pen, `${entry.label}\n`, null)
}

const writePlan = (
  pen: Pen,
  entry: PlanEntry,
  flipped: readonly StoredPlan[]
): void => {
  breakLine(pen)
  if (flipped.length > 0) {
    writeText(pen, flipped.map(() => 'Plan superseded\n').join(''), null)
  }
  if (entry.state === 'cleared') {
    writeText(pen, 'Plan superseded\n', null)
    return
  }
  const steps = entry.steps ?? []
  if (entry.text !== undefined && entry.text.length > 0) {
    writeText(pen, `${clean(entry.text)}\n`, null)
  }
  if (entry.explanation !== undefined && entry.explanation.length > 0) {
    writeText(pen, `${clean(entry.explanation)}\n`, null)
  }
  for (const step of steps) {
    const active =
      step.active === undefined ? '' : ` (${cleanLine(step.active)})`
    writeText(pen, `  ${step.status} ${clean(step.text)}${active}\n`, null)
  }
  if (
    (entry.text === undefined || entry.text.length === 0) &&
    steps.length === 0 &&
    (entry.explanation === undefined || entry.explanation.length === 0)
  ) {
    writeText(pen, 'Plan\n', null)
  }
}

const supersededBy = (pen: Pen, entry: SharedEntry): readonly StoredPlan[] => {
  if (entry.type === 'raw') return []
  const before = pen.projection
  pen.projection = applyProjection(before, entry)
  if (entry.type !== 'plan' || entry.state !== 'snapshot') return []
  return [...pen.projection.plans.entries()]
    .filter(([key, plan]) => {
      if (plan.planId === entry.planId || !plan.superseded) return false
      return before.plans.get(key)?.superseded !== true
    })
    .map(([, plan]) => plan)
}

const writeTurnCompleted = (
  pen: Pen,
  entry: Extract<SharedEntry, { type: 'turn.completed' }>,
  providerName: string
): void => {
  breakLine(pen)
  writeText(pen, `${turnWords(entry, providerName)}\n`, null)
  const turnId = entry.turnId
  if (turnId === undefined) return
  pen.closedTurns.add(turnId)
  writeHeldUsage(pen, turnId)
}

type ApprovalRequestedEntry = Extract<
  SharedEntry,
  { type: 'approval.requested' }
>
type ApprovalResolvedEntry = Extract<SharedEntry, { type: 'approval.resolved' }>

// A user approves exactly what they read. Format characters (Cf) are
// invisible yet reorder or hide text: a bidi override or isolate could
// show a command, path or host in an order other than the real one.
const approvalHiddenCharacters = /[\p{Cc}\p{Cf}]/gu

/** One approval field, single-line, with nothing hidden or reordered. */
const cleanApproval = (text: string): string =>
  text.replace(approvalHiddenCharacters, '')

// An id the user types back cannot be cleaned: the shown id must be the
// real one. A control or format character is spelled out instead, and a
// backslash too, so an escaped id never looks like a plain one.
const approvalIdentifierEscapes = /[\p{Cc}\p{Cf}\\]/u
const approvalIdentifierEscapesAll = /[\p{Cc}\p{Cf}\\]/gu

/** An approval or choice id, shown as is or visibly escaped. */
const approvalIdentifier = (id: string): string =>
  approvalIdentifierEscapes.test(id)
    ? id.replace(approvalIdentifierEscapesAll, character =>
        character === '\\'
          ? '\\\\'
          : `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`
      )
    : id

const oneLine = (parts: readonly string[]): string =>
  parts.map(part => cleanApproval(part)).join(' ')

const approvalSubject = (
  subject: ApprovalRequestedEntry['subject']
): string => {
  switch (subject.kind) {
    case 'command':
      return subject.cwd === undefined
        ? `command ${cleanApproval(subject.command)}`
        : `command ${oneLine([subject.command, subject.cwd])}`
    case 'file-change':
      return `file-change ${oneLine(subject.paths)}`
    case 'file-read':
      return `file-read ${oneLine(subject.paths)}`
    case 'network':
      return `network ${oneLine([
        subject.host,
        ...(subject.url === undefined ? [] : [subject.url]),
        ...(subject.command === undefined ? [] : [subject.command])
      ])}`
    case 'access':
      return subject.paths === undefined
        ? `access ${cleanApproval(subject.description)}`
        : `access ${oneLine([subject.description, ...subject.paths])}`
    case 'mcp-tool':
      return subject.server === undefined
        ? `mcp-tool ${cleanApproval(subject.tool)}`
        : `mcp-tool ${oneLine([subject.tool, subject.server])}`
    case 'folder-trust':
      return `folder-trust ${oneLine([subject.folder, ...subject.gates])}`
    case 'other':
      return `other ${cleanApproval(subject.title)}`
    default:
      return unreachable(subject)
  }
}

const approvalRequest = (entry: ApprovalRequestedEntry): string =>
  [
    `Approval ${approvalIdentifier(entry.approvalId)}: ${approvalSubject(entry.subject)}\n`,
    ...(entry.reason === undefined ? [] : [`${cleanApproval(entry.reason)}\n`]),
    ...entry.choices.map(choice => {
      const unavailable =
        choice.unavailable === undefined
          ? ''
          : ` unavailable: ${cleanApproval(choice.unavailable.reason)}`
      const label = `${approvalIdentifier(choice.id)} ${choice.effect} ${choice.scope}`
      const remembers =
        choice.scope === 'once'
          ? ''
          : ` remembers: ${cleanApproval(choice.remembers)}`
      return `  ${label}${remembers}${unavailable}\n`
    })
  ].join('')

const approvalResolution = (entry: ApprovalResolvedEntry): string => {
  const id = approvalIdentifier(entry.approvalId)
  switch (entry.outcome) {
    case 'disconnected':
    case 'responded':
    case 'withdrawn':
      return `Approval ${id} resolved: ${entry.outcome}\n`
    case 'cancelled': {
      const choice =
        entry.choiceId === undefined
          ? ''
          : ` ${approvalIdentifier(entry.choiceId)}`
      return `Approval ${id} resolved: cancelled ${entry.by}${choice}\n`
    }
    case 'approved':
    case 'declined':
    case 'unknown': {
      const choice =
        entry.choiceId === undefined
          ? ''
          : ` ${approvalIdentifier(entry.choiceId)}`
      return `Approval ${id} resolved: ${entry.outcome}${choice}\n`
    }
    default:
      return unreachable(entry)
  }
}

export const renderHuman = (
  pen: Pen,
  entry: SharedEntry,
  providerName: string
): void => {
  const flipped = supersededBy(pen, entry)
  switch (entry.type) {
    case 'session.started':
    case 'session.forked':
    case 'session.state':
    case 'turn.started':
    case 'turn.confirmed':
      return
    case 'plan':
      writePlan(pen, entry, flipped)
      return
    case 'turn.completed':
      writeTurnCompleted(pen, entry, providerName)
      return
    case 'usage':
      writeUsage(pen, entry)
      return
    case 'limits': {
      const line = formatLimitsLine(entry, Date.now())
      if (line === null) return
      breakLine(pen)
      writeText(pen, `${line}\n`, null)
      return
    }
    case 'message.user': {
      if (!entry.steer && entry.text === pen.lastUser) return
      pen.lastUser = entry.text
      breakLine(pen)
      writeText(
        pen,
        entry.steer
          ? `Steered: ${clean(entry.text)}\n`
          : `${clean(entry.text)}\n`,
        null
      )
      const images = (entry.images ?? [])
        .map(imageLine)
        .filter((line): line is string => line !== null)
      if (images.length > 0) writeText(pen, images.join(''), null)
      return
    }
    case 'message.queued':
      breakLine(pen)
      writeText(pen, `Queued ${cleanLine(entry.messageId)}\n`, null)
      return
    case 'message.resolved':
      breakLine(pen)
      writeText(
        pen,
        `Message ${cleanLine(entry.messageId)}: ${entry.outcome}${entry.outcome === 'delivered' ? '' : ` (${cleanLine(entry.reason)})`}\n`,
        null
      )
      return
    case 'text.delta':
      noteLabel(pen, entry)
      writeDelta(pen, streamKey(entry, 'text'), clean(entry.text), '', plain)
      return
    case 'text.completed':
      noteLabel(pen, entry)
      writeDone(pen, streamKey(entry, 'text'), clean(entry.text), '', plain)
      return
    case 'reasoning.delta':
      writeDelta(
        pen,
        streamKey(entry, 'reasoning'),
        clean(entry.text),
        pen.color ? '' : '· ',
        value => (pen.color ? paint(pen, value) : value)
      )
      return
    case 'reasoning.completed':
      writeDone(
        pen,
        streamKey(entry, 'reasoning'),
        clean(entry.text),
        pen.color ? '' : '· ',
        value => (pen.color ? paint(pen, value) : value)
      )
      return
    case 'tool.started':
      breakLine(pen)
      writeText(pen, `${toolHeader(entry)}\n`, null)
      return
    case 'tool.output':
      pen.sawOutput.add(entry.toolCallId)
      writeIndented(pen, entry.toolCallId, clean(entry.text))
      return
    case 'tool.completed': {
      if (!pen.sawOutput.has(entry.toolCallId) && entry.output.length > 0) {
        writeIndented(pen, entry.toolCallId, clean(entry.output))
      }
      writeToolDetails(pen, entry)
      if (entry.status === 'stopped') {
        breakLine(pen)
        writeText(pen, '  stopped\n', null)
        return
      }
      if (entry.exitCode !== undefined) {
        breakLine(pen)
        writeText(pen, `  exit ${entry.exitCode}\n`, null)
      }
      return
    }
    case 'question':
      breakLine(pen)
      for (const question of entry.questions) {
        const header =
          question.header === undefined ? '' : ` (${clean(question.header)})`
        writeText(
          pen,
          `Question ${clean(question.id)}${header}:\n${clean(question.text)}\n`,
          null
        )
        for (const option of question.options)
          writeText(
            pen,
            `- ${clean(option.label)}${option.description === undefined ? '' : `: ${clean(option.description)}`}\n`,
            null
          )
      }
      return
    case 'question.answered':
      breakLine(pen)
      writeText(
        pen,
        entry.outcome === 'declined'
          ? 'Declined\n'
          : `Answered: ${clean(entry.text)}\n`,
        null
      )
      return
    case 'approval.requested':
      breakLine(pen)
      writeText(pen, approvalRequest(entry), null)
      return
    case 'approval.resolved':
      breakLine(pen)
      writeText(pen, approvalResolution(entry), null)
      return
    case 'error':
      breakLine(pen)
      writeText(
        pen,
        `${entry.retrying ? 'Retrying: ' : ''}${providerError(providerName, entry.message)}\n`,
        null
      )
      return
    case 'notice':
      breakLine(pen)
      writeText(pen, `Note: ${clean(entry.message)}\n`, null)
      return
    case 'session.selection':
      breakLine(pen)
      writeText(pen, `Model: ${clean(entry.model)}\n`, null)
      return
    case 'session.compacted':
      breakLine(pen)
      writeText(
        pen,
        `Summarized ${clean(entry.collapsedTurns.from)}..${clean(entry.collapsedTurns.to)} (${clean(entry.direction)})\n`,
        null
      )
      return
    case 'session.restored':
      breakLine(pen)
      writeText(
        pen,
        `Restored before ${clean(entry.pivotTurn)} (discarded ${clean(entry.discardedTurns.from)}..${clean(entry.discardedTurns.to)})\n`,
        null
      )
      return
    case 'session.rebound':
      breakLine(pen)
      writeText(pen, 'Rebound session for updated host tools\n', null)
      return
    case 'session.switched':
      breakLine(pen)
      writeText(
        pen,
        `Switched to ${clean(entry.to.provider)} ${clean(entry.to.model)}\n`,
        null
      )
      return
    case 'session.handoff':
      breakLine(pen)
      writeText(pen, 'Handoff delivered\n', null)
      return
    case 'diagnostic.unmapped':
      breakLine(pen)
      writeText(pen, `${paint(pen, clean(entry.method))}\n`, null)
      return
    case 'compaction.started':
    case 'compaction.finished':
      return
    case 'turn.diff':
      // Each edit already has its own line; the whole turn's diff is not printed.
      return
    case 'goal.updated':
    case 'goal.cleared':
      // A goal is reported again with nearly every item; the session's
      // current goal is getSession().goal.
      return
    case 'helper.started':
    case 'helper.completed':
      breakLine(pen)
      writeText(pen, `${paint(pen, entry.type)}\n`, null)
      return
    case 'work.changed':
      breakLine(pen)
      writeText(
        pen,
        `${paint(pen, entry.type)} ${clean(entry.work.kind)} ${clean(entry.work.workId)} ${entry.work.state}\n`,
        null
      )
      return
    case 'work.ended':
      breakLine(pen)
      writeText(
        pen,
        `${paint(pen, entry.type)} ${clean(entry.workId)} ${entry.state}\n`,
        null
      )
      return
    case 'raw':
      // The provider's vendor-neutral label; the frame itself is not read.
      breakLine(pen)
      writeText(pen, `${paint(pen, clean(entry.label ?? 'raw'))}\n`, null)
      return
    default:
      unreachable(entry)
  }
}

const completedKey = (entry: SharedEntry): string | null => {
  switch (entry.type) {
    case 'text.delta':
    case 'text.completed':
      return streamKey(entry, 'text')
    case 'reasoning.delta':
    case 'reasoning.completed':
      return streamKey(entry, 'reasoning')
    case 'session.started':
    case 'session.forked':
    case 'session.compacted':
    case 'session.restored':
    case 'session.rebound':
    case 'session.switched':
    case 'session.handoff':
    case 'session.state':
    case 'turn.started':
    case 'turn.confirmed':
    case 'turn.completed':
    case 'plan':
    case 'message.user':
    case 'message.queued':
    case 'message.resolved':
    case 'tool.started':
    case 'tool.output':
    case 'tool.completed':
    case 'helper.started':
    case 'helper.completed':
    case 'question':
    case 'question.answered':
    case 'approval.requested':
    case 'approval.resolved':
    case 'error':
    case 'notice':
    case 'session.selection':
    case 'diagnostic.unmapped':
    case 'raw':
    case 'usage':
    case 'turn.diff':
    case 'goal.updated':
    case 'goal.cleared':
    case 'limits':
    case 'compaction.started':
    case 'compaction.finished':
    case 'work.changed':
    case 'work.ended':
      return null
    default:
      return unreachable(entry)
  }
}

/**
 * A log read back, as history or the catch-up part of attach. A reply or
 * reasoning item that completed is shown once, from its completed text;
 * its deltas are dropped. One still streaming shows its deltas so far.
 * The pen records which, so live events after this catch-up do not draw
 * that body again.
 */
export const renderLog = (
  pen: Pen,
  entries: readonly SharedEntry[],
  providerName: string
): void => {
  const completed = new Set<string>()
  for (const entry of entries) {
    if (entry.type !== 'text.completed' && entry.type !== 'reasoning.completed')
      continue
    const key = completedKey(entry)
    if (key !== null) completed.add(key)
  }
  for (const entry of entries) {
    const key = completedKey(entry)
    const delta =
      entry.type === 'text.delta' || entry.type === 'reasoning.delta'
    if (delta && key !== null && completed.has(key)) continue
    renderHuman(pen, entry, providerName)
  }
}
