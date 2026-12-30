import {
  connectSessionManager,
  type UsageHistory
} from '@on-mission/hyperdrive'
import { sum, unique } from 'radash'
import { ArgumentError, dataDirectoryArg, parseArguments } from './arguments.js'
import { usageHelp } from './help.js'
import { builtInProviders } from './providers.js'
import { cleanLine, modelText, unreachable } from './render.js'
import {
  summarizeUsage,
  type UsageCostSums,
  type UsageSummary,
  type UsageSummaryGroup
} from './usage-summary.js'
import {
  defaultUsageWindow,
  type UsageWindow,
  windows
} from './usage-window.js'

const isUsageWindow = (value: string): value is UsageWindow =>
  Object.hasOwn(windows, value)

const parseWindow = (value: string | undefined): UsageWindow => {
  if (value === undefined) return defaultUsageWindow
  if (isUsageWindow(value)) return value
  throw new ArgumentError('The arguments are not valid.')
}

const periodLabel = (window: UsageWindow): string => {
  switch (window) {
    case '24h':
      return 'Last 24 hours'
    case '7d':
      return 'Last 7 days'
    case '30d':
      return 'Last 30 days'
    default:
      return unreachable(window)
  }
}

const count = (value: number): string => value.toLocaleString('en-US')

/**
 * `$0.00` is a real zero. A non-zero cost under half a cent prints
 * `<$0.01`, never `$0.00`.
 */
const money = (value: number): string => {
  if (value === 0) return '$0.00'
  if (value > 0 && value < 0.005) return '<$0.01'
  return `$${value.toFixed(2)}`
}

/** The human token count is `total`. A null total is omitted, not shown as zero. */
const tokenPart = (tokens: UsageSummaryGroup['tokens']): string | null => {
  const total = tokens.total.sum
  if (total === null) return null
  return `${count(total)} tokens`
}

const costPart = (cost: UsageCostSums): string | null => {
  const vendor = cost.vendor
  const estimate = cost.estimate
  if (vendor === null && estimate === null) return null
  if (vendor !== null && estimate !== null) {
    const total = money(vendor + estimate)
    const split = `vendor ${money(vendor)} + estimated ${money(estimate)}`
    return `${total} API price (${split})`
  }
  if (vendor !== null) return `${money(vendor)} (API price)`
  if (estimate === null) return null
  return `~${money(estimate)} (estimated, API price)`
}

const missingPart = (turnsWithoutUsage: number): string | null => {
  if (turnsWithoutUsage === 0) return null
  const noun = turnsWithoutUsage === 1 ? 'turn' : 'turns'
  return `${count(turnsWithoutUsage)} ${noun} without usage`
}

/** Turns that have a usage frame and a null cost. The summary records the count. */
const withoutCostPart = (turnsWithoutCost: number): string | null => {
  if (turnsWithoutCost === 0) return null
  const noun = turnsWithoutCost === 1 ? 'turn' : 'turns'
  return `${count(turnsWithoutCost)} ${noun} without cost`
}

const sessionGap = (sessions: number): string | null => {
  if (sessions === 0) return null
  const noun = sessions === 1 ? 'session' : 'sessions'
  return `${count(sessions)} ${noun} unreadable`
}

const qualify = (part: string, partial: boolean): string =>
  partial ? `at least ${part}` : part

const incompletePart = (turns: number): string | null => {
  if (turns === 0) return null
  const noun = turns === 1 ? 'turn' : 'turns'
  return `${count(turns)} ${noun} with incomplete token counts`
}

const turnsPart = (turns: number): string => {
  const noun = turns === 1 ? 'turn' : 'turns'
  return `${count(turns)} ${noun}`
}

type HeadlineTotals = Pick<
  UsageSummaryGroup,
  | 'turns'
  | 'tokens'
  | 'costUsd'
  | 'turnsWithoutUsage'
  | 'turnsWithoutCost'
  | 'turnsWithIncompleteTokens'
>

/**
 * One summary line after its label. Any `missing` on the token total or
 * `unknown` cost makes the line incomplete. A named gap (no usage, no
 * cost, incomplete tokens, an unreadable session) says why; when none is
 * present, a count-free "some amounts unreported" marks it. A partial sum
 * never reads as complete. A line with turns never reads "no turns".
 */
const headline = (
  label: string,
  totals: HeadlineTotals,
  sessionsUnreadable = 0
): string => {
  const token = tokenPart(totals.tokens)
  const cost = costPart(totals.costUsd)
  const sums = [
    token === null
      ? null
      : qualify(
          token,
          totals.tokens.total.missing > 0 || sessionsUnreadable > 0
        ),
    cost === null
      ? null
      : qualify(cost, totals.costUsd.unknown > 0 || sessionsUnreadable > 0)
  ].filter((part): part is string => part !== null)
  const partial = totals.tokens.total.missing > 0 || totals.costUsd.unknown > 0
  const usageGap = missingPart(totals.turnsWithoutUsage)
  const named = [
    usageGap,
    withoutCostPart(totals.turnsWithoutCost),
    incompletePart(totals.turnsWithIncompleteTokens),
    sessionGap(sessionsUnreadable)
  ].filter((part): part is string => part !== null)
  const gaps =
    named.length === 0 && partial ? ['some amounts unreported'] : named
  if (gaps.length === 0) {
    if (sums.length === 0) {
      // A turn whose `byModel` gave this model no share has no amounts here.
      if (totals.turns > 0) return `${label}: ${turnsPart(totals.turns)}`
      return `${label}: no turns`
    }
    return `${label}: ${sums.join(' · ')}`
  }
  if (
    sums.length === 0 &&
    totals.turns > 0 &&
    totals.turnsWithoutUsage === totals.turns
  ) {
    const base = `${label}: ${turnsPart(totals.turns)}, no usage`
    const rest = gaps.filter(gap => gap !== usageGap)
    if (rest.length === 0) return base
    return `${base} — incomplete: ${rest.join(' · ')}`
  }
  const parts =
    sums.length === 0 && totals.turns > 0
      ? [turnsPart(totals.turns), ...gaps]
      : [...gaps, ...sums]
  return `${label} — incomplete: ${parts.join(' · ')}`
}

const formatGroup = (group: UsageSummaryGroup): string => {
  const model =
    group.name === null ? '(unknown model)' : cleanLine(modelText(group.name))
  return headline(`  ${cleanLine(group.provider)} ${model}`, group)
}

const formatSummary = (window: UsageWindow, summary: UsageSummary): string => {
  const lines = [
    headline(periodLabel(window), summary.totals, summary.sessionsUnreadable),
    ...summary.groups.map(formatGroup),
    ...summary.unreadableSessions.map(({ sessionId, kind }) =>
      cleanLine(`  Could not read session ${sessionId} (${kind}).`)
    ),
    ''
  ]
  return lines.join('\n')
}

const historyTotals = (rows: UsageHistory['rows']) => ({
  requests: sum(rows, row => row.requests),
  tokens: sum(rows, row => row.tokens.input + row.tokens.output),
  cost: sum(rows, row => row.costUsd ?? 0),
  unpriced: sum(rows, row => row.unpricedRequests)
})

const historyLine = (label: string, rows: UsageHistory['rows']): string => {
  const totals = historyTotals(rows)
  return cleanLine(
    [
      label,
      `${count(totals.requests)} requests`,
      `${count(totals.tokens)} tokens`,
      money(totals.cost),
      ...(totals.unpriced > 0 ? [`${count(totals.unpriced)} unpriced`] : [])
    ].join('  ')
  )
}

/** Each vendor's own history: all of it, and the part Hyper ran. */
const formatHistory = (window: UsageWindow, history: UsageHistory): string => {
  const lines = [`${periodLabel(window)}, from the vendors' own history`]
  for (const source of history.sources) {
    const rows = history.rows.filter(row => row.provider === source.provider)
    lines.push(
      historyLine(`${source.provider} all`, rows),
      historyLine(
        `${source.provider} in Hyper`,
        rows.filter(row => row.inHyper)
      )
    )
    const days = unique(rows.map(row => row.day))
    for (const day of days) {
      for (const row of rows.filter(entry => entry.day === day)) {
        lines.push(
          historyLine(
            `  ${day} ${modelText(row.name)}${row.inHyper ? ' (Hyper)' : ''}`,
            [row]
          )
        )
      }
    }
    const files = source.found
      ? [
          `${count(source.files)} files`,
          `${count(source.filesFromCache)} from cache`,
          `${count(source.filesSkipped)} skipped`
        ]
      : ['no history folder']
    const above = (value: number, label: string) =>
      value > 0 ? [`${count(value)} ${label}`] : []
    lines.push(
      cleanLine(
        `  ${[
          ...files,
          ...above(source.unlistedFolders, 'unlisted folders'),
          `${count(source.malformed)} malformed`,
          `${count(source.unreadableFiles)} unreadable`,
          ...above(source.failedFiles, 'failed'),
          ...above(source.pending, 'pending'),
          `${count(source.durationMs)} ms`
        ].join(', ')}`
      ),
      cleanLine(
        source.pricing === null
          ? '  no prices: costs are not estimated'
          : `  prices: ${source.pricing.source}, as of ${source.pricing.asOf}`
      )
    )
  }
  lines.push('')
  return lines.join('\n')
}

export const runUsage = async (args: readonly string[]): Promise<void> => {
  const { values } = parseArguments({
    args: [...args],
    options: {
      since: { type: 'string' },
      data: { type: 'string' },
      json: { type: 'boolean' },
      history: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      verbose: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: false
  })
  if (values.help === true) {
    process.stdout.write(usageHelp)
    return
  }
  const window = parseWindow(values.since)
  const now = Date.now()
  const manager = await connectSessionManager({
    dataDirectory: dataDirectoryArg(values.data)
  })
  if (values.history === true) {
    const history = await manager.usageHistory({
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      since: now - windows[window]
    })
    process.stdout.write(
      values.json === true
        ? `${JSON.stringify(history)}\n`
        : formatHistory(window, history)
    )
    return
  }
  const summary = await summarizeUsage({
    manager,
    since: now - windows[window],
    now,
    providers: builtInProviders
  })
  if (values.json === true) {
    process.stdout.write(`${JSON.stringify(summary)}\n`)
    return
  }
  process.stdout.write(formatSummary(window, summary))
}
