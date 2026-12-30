import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, platform, release } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

/**
 * Hyper's guarantees (proposals/hyper-guarantees.md) and the standard cases
 * that prove each. A guarantee with no case yet shows as not run.
 */
export const guarantees: readonly {
  id: string
  text: string
  cases: readonly string[]
}[] = [
  {
    id: 'A1',
    text: 'status() reports truthfully',
    cases: ['status', 'signed-out', 'install']
  },
  { id: 'A2', text: 'install() from nothing', cases: [] },
  { id: 'A3', text: 'sign-in lanes', cases: [] },
  { id: 'A4', text: 'plan limits', cases: ['limits'] },
  { id: 'A5', text: 'usage history', cases: ['usage-history'] },
  {
    id: 'A6',
    text: 'commands and skills listed, and run from text',
    cases: [
      'commands',
      'commands:without-session',
      'commands:late-skill',
      'skill-from-text'
    ]
  },
  { id: 'B1', text: 'startSession answers', cases: ['reply'] },
  { id: 'B2', text: 'inputs reach the harness as given', cases: ['inputs'] },
  {
    id: 'B3',
    text: 'output word for word',
    cases: ['reply', 'helper', 'tools', 'tool-image', 'tool-ui']
  },
  { id: 'B4', text: 'steering', cases: ['steer', 'vendor-steer'] },
  {
    id: 'B5',
    text: 'queued messages',
    cases: ['queued-batch', 'queued-command']
  },
  {
    id: 'B6',
    text: 'stop ends the turn and its command',
    cases: ['stop', 'stop-after-send']
  },
  {
    id: 'B7',
    text: 'approvals and questions',
    cases: [
      'approval',
      'approval-note',
      'approval-kill',
      'question',
      'folder-trust'
    ]
  },
  { id: 'B8', text: 'model and settings changes', cases: ['selection'] },
  { id: 'B9', text: 'host tools', cases: ['live-tools', 'inputs'] },
  { id: 'B10', text: 'host-tool changes as reported', cases: ['live-tools'] },
  {
    id: 'B11',
    text: 'errors explained',
    cases: ['missing-model', 'signed-out']
  },
  {
    id: 'B12',
    text: "a turn's diff is the harness's own, or none",
    cases: ['turn-diff']
  },
  {
    id: 'B13',
    text: 'continueTurn carries on a cut-off turn with no new message',
    cases: ['continue-turn']
  },
  // No live case: a usage limit can't be reached on demand. Offline tests
  // replay the harnesses' recorded and published frames.
  {
    id: 'B14',
    text: 'a turn ended at a usage limit says when and which, and holds the waiting messages',
    cases: []
  },
  {
    id: 'B15',
    text: "goals are set, reported and cleared the harness's own way",
    cases: ['goal']
  },
  { id: 'C1', text: 'detach and take back', cases: ['detach'] },
  { id: 'C2', text: 'app killed mid-turn', cases: ['kill', 'approval-kill'] },
  { id: 'C3', text: 'agent dies', cases: ['agent-died'] },
  { id: 'C4', text: 'Keeper dies', cases: ['keeper-died'] },
  {
    id: 'C5',
    text: 'opening never starts work',
    cases: ['reopen', 'open-holds']
  },
  {
    id: 'C6',
    text: 'nothing lost or doubled',
    cases: ['kill', 'detach', 'queue', 'close-busy', 'many', 'reopen']
  },
  {
    id: 'C7',
    text: 'takes over the previous release; rollback from the pre-update backup',
    cases: ['takeover']
  },
  { id: 'C8', text: 'migration on open', cases: ['migrate'] },
  { id: 'D1', text: 'whole and ranged reads', cases: ['conversation:reads'] },
  { id: 'D2', text: 'live subscriber', cases: ['conversation:live-reader'] },
  { id: 'D3', text: 'summarize', cases: ['conversation'] },
  { id: 'D4', text: 'restoreTo', cases: ['conversation'] },
  { id: 'D5', text: 'fork', cases: ['conversation:fork'] },
  { id: 'D6', text: 'switchSession', cases: ['conversation:switch'] },
  { id: 'D7', text: 'ask', cases: ['conversation'] },
  { id: 'D8', text: 'deleteSession', cases: ['delete'] },
  { id: 'D9', text: 'compact on request', cases: ['compact'] },
  { id: 'E1', text: 'close leaves nothing running', cases: ['*'] },
  { id: 'E2', text: 'no idle stops', cases: ['idle'] },
  {
    id: 'E3',
    text: 'no agent started on its own',
    cases: ['reopen', 'open-holds']
  }
]

/**
 * Gaps Ray accepted as known (they show, and don't block): provider and case.
 */
export const knownGaps: readonly {
  provider: string
  case: string
  reason: string
}[] = [
  {
    provider: 'codex',
    case: 'vendor-steer',
    reason: 'not exercised (no trigger)'
  }
]

export const outcomeSchema = z.enum([
  'pass',
  'fail',
  'not-supported',
  'not-run',
  'not-on-account',
  'known-gap'
])
export type Outcome = z.infer<typeof outcomeSchema>

/**
 * One case's result on one machine. `leftovers` is E1's evidence: the
 * processes left after close, or null when that wasn't checked.
 */
const resultRowSchema = z.object({
  case: z.string(),
  provider: z.string(),
  outcome: outcomeSchema,
  reason: z.string().optional(),
  ms: z.number(),
  observed: z.record(z.string(), z.string()).optional(),
  declinedRequests: z.array(z.string()).optional(),
  leftovers: z.array(z.number()).nullable(),
  evidence: z.string().optional()
})
export type ResultRow = z.infer<typeof resultRowSchema>

/** The machine a results file comes from. */
const machineHeaderSchema = z.object({
  machine: z.object({
    label: z.string(),
    os: z.string(),
    arch: z.string(),
    osVersion: z.string(),
    node: z.string(),
    hyper: z.string()
  }),
  providers: z.record(z.string(), z.string()),
  startedAt: z.string()
})
export type MachineHeader = z.infer<typeof machineHeaderSchema>

/** The results file for this machine: HYPER_STANDARD_RESULTS, else standard-results/<os>-<arch>.jsonl. */
export const resultsFile = (): string =>
  process.env['HYPER_STANDARD_RESULTS'] ??
  join('standard-results', `${machineLabel()}.jsonl`)

const machineLabel = () =>
  process.env['HYPER_STANDARD_MACHINE'] ?? `${platform()}-${arch()}`

/** Starts this machine's results file with its header; earlier results in it are replaced. */
export const writeHeader = (
  hyper: string,
  providers: Record<string, string>
) => {
  const file = resultsFile()
  mkdirSync(dirname(file), { recursive: true })
  const header: MachineHeader = {
    machine: {
      label: machineLabel(),
      os: platform(),
      arch: arch(),
      osVersion: release(),
      node: process.version,
      hyper
    },
    providers,
    startedAt: new Date().toISOString()
  }
  writeFileSync(file, `${JSON.stringify(header)}\n`)
}

export const appendResult = (row: ResultRow) =>
  appendFileSync(resultsFile(), `${JSON.stringify(row)}\n`)

// Worst first: a cell is the first of these that any of its rows has.
const severity: readonly Outcome[] = [
  'fail',
  'not-run',
  'not-on-account',
  'known-gap',
  'pass',
  'not-supported'
]

type Machine = { header: MachineHeader; rows: ResultRow[] }

const readMachine = (file: string): Machine => {
  const [first, ...rest] = readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
  if (first === undefined) throw new Error(`${file} is empty`)
  return {
    header: machineHeaderSchema.parse(JSON.parse(first)),
    rows: rest.map(line => resultRowSchema.parse(JSON.parse(line)))
  }
}

/** A guarantee's outcome for one provider on one machine. */
export const cellOf = (
  guarantee: (typeof guarantees)[number],
  provider: string,
  rows: readonly ResultRow[]
): { outcome: Outcome; reasons: string[] } => {
  const mine = rows.filter(row => row.provider === provider)
  if (guarantee.cases.length === 0)
    return { outcome: 'not-run', reasons: ['no case yet'] }
  if (guarantee.cases.includes('*')) {
    // Each case's latest row whose leftover check ran: null means not
    // checked, and a rerun replaces an earlier result.
    const latest = new Map<string, ResultRow>()
    for (const row of mine) latest.set(row.case, row)
    const checked = [...latest.values()].filter(row => row.leftovers !== null)
    const left = checked.filter(row => (row.leftovers ?? []).length > 0)
    if (checked.length === 0)
      return { outcome: 'not-run', reasons: ['no case checked'] }
    return left.length > 0
      ? {
          outcome: 'fail',
          reasons: left.map(
            row => `${row.case}: left ${(row.leftovers ?? []).join(',')}`
          )
        }
      : { outcome: 'pass', reasons: [] }
  }
  const outcomes = guarantee.cases.map(name => {
    // The latest row wins: a rerun of one case comes after the full run.
    const row = mine.findLast(item => item.case === name)
    return row === undefined
      ? { outcome: 'not-run' as const, reason: `${name}: not run` }
      : {
          outcome: row.outcome,
          reason:
            row.reason === undefined ? undefined : `${name}: ${row.reason}`
        }
  })
  const outcome = outcomes.every(item => item.outcome === 'not-supported')
    ? 'not-supported'
    : (severity.find(level =>
        outcomes.some(
          item => item.outcome === level && level !== 'not-supported'
        )
      ) ?? 'pass')
  return {
    outcome,
    reasons: outcomes.flatMap(item =>
      item.outcome === outcome && item.reason !== undefined ? [item.reason] : []
    )
  }
}

// A table cell's text: a pipe or a line break would break the row.
const cellText = (text: string) =>
  text.replaceAll('|', '\\|').replaceAll(/\r?\n/g, ' ')

const shown: Record<Outcome, string> = {
  pass: 'pass',
  fail: '**FAIL**',
  'not-supported': 'not supported',
  'not-run': '**not run**',
  'not-on-account': 'not on this account',
  'known-gap': 'known gap'
}

/**
 * Merges every machine's results into one table (guarantee × provider × OS),
 * a table of what each case observed and how long it took, and a JSON copy.
 * Returns whether the release gate passes: no fail and nothing not run, and
 * account limits only when accepted.
 */
export const collect = (
  files: readonly string[],
  options: {
    out: string
    previous?: string
    acceptAccount?: boolean
    notRunReason?: string
  }
): boolean => {
  // Files from the same machine (e.g. a run per provider) are one machine,
  // oldest run first, so a case's latest row is the last one.
  const machines = [
    ...files
      .map(readMachine)
      .sort((a, b) => a.header.startedAt.localeCompare(b.header.startedAt))
      .reduce((byLabel, next) => {
        const label = next.header.machine.label
        const seen = byLabel.get(label)
        byLabel.set(
          label,
          seen === undefined
            ? next
            : {
                header: {
                  ...seen.header,
                  machine: {
                    ...seen.header.machine,
                    // Runs of different builds on one machine show both.
                    hyper: [
                      ...new Set([
                        ...seen.header.machine.hyper.split(' + '),
                        next.header.machine.hyper
                      ])
                    ].join(' + ')
                  },
                  providers: {
                    ...seen.header.providers,
                    ...next.header.providers
                  }
                },
                rows: [...seen.rows, ...next.rows]
              }
        )
        return byLabel
      }, new Map<string, Machine>())
      .values()
  ]
  const providers = [
    ...new Set(machines.flatMap(m => m.rows.map(row => row.provider)))
  ].sort()
  const columns = providers.flatMap(provider =>
    machines.map(machine => ({ provider, machine }))
  )
  const cells = guarantees.map(guarantee => ({
    id: guarantee.id,
    text: guarantee.text,
    cells: columns.map(({ provider, machine }) => ({
      provider,
      machine: machine.header.machine.label,
      ...(provider in machine.header.providers
        ? cellOf(guarantee, provider, machine.rows)
        : {
            outcome: 'not-run' as const,
            reasons: [options.notRunReason ?? 'not run on this machine']
          })
    }))
  }))
  const lines = [
    `# Hyper guarantees: results`,
    '',
    ...machines.map(
      m =>
        `- ${m.header.machine.label}: ${m.header.machine.os} ${m.header.machine.osVersion} ${m.header.machine.arch}, Node ${m.header.machine.node}, Hyper ${m.header.machine.hyper}, ${Object.entries(
          m.header.providers
        )
          .map(([id, version]) => `${id} ${version}`)
          .join(', ')} (${m.header.startedAt})`
    ),
    '',
    `| # | Guarantee | ${columns.map(c => `${c.provider} ${c.machine.header.machine.label}`).join(' | ')} |`,
    `|---|---|${columns.map(() => '---').join('|')}|`,
    ...cells.map(
      row =>
        `| ${row.id} | ${row.text} | ${row.cells
          .map(cell =>
            cell.reasons.length > 0 && cell.outcome !== 'pass'
              ? `${shown[cell.outcome]} (${cellText(cell.reasons.join('; '))})`
              : shown[cell.outcome]
          )
          .join(' | ')} |`
    ),
    '',
    '## Cases: time and what they observed',
    '',
    '| Machine | Provider | Case | Outcome | Seconds | Observed |',
    '|---|---|---|---|---|---|',
    ...machines.flatMap(m =>
      m.rows.map(
        row =>
          `| ${m.header.machine.label} | ${row.provider} | ${row.case} | ${shown[row.outcome]} | ${(row.ms / 1000).toFixed(0)} | ${cellText(
            [
              ...Object.entries(row.observed ?? {}).map(
                ([name, value]) => `${name}: ${value}`
              ),
              ...(row.declinedRequests ?? [])
            ].join(', ')
          )} |`
      )
    )
  ]
  const changes: string[] = []
  if (options.previous !== undefined) {
    const before = JSON.parse(readFileSync(options.previous, 'utf8')) as {
      cells: typeof cells
      observed: { key: string; value: string }[]
    }
    for (const row of cells)
      for (const cell of row.cells) {
        const old = before.cells
          .find(item => item.id === row.id)
          ?.cells.find(
            item =>
              item.provider === cell.provider && item.machine === cell.machine
          )
        if (old === undefined)
          changes.push(
            `${row.id} ${cell.provider} ${cell.machine}: new (${cell.outcome})`
          )
        else if (old.outcome !== cell.outcome)
          changes.push(
            `${row.id} ${cell.provider} ${cell.machine}: ${old.outcome} → ${cell.outcome}`
          )
      }
    for (const row of before.cells)
      for (const old of row.cells)
        if (
          !cells.some(
            item =>
              item.id === row.id &&
              item.cells.some(
                cell =>
                  cell.provider === old.provider && cell.machine === old.machine
              )
          )
        )
          changes.push(
            `${row.id} ${old.provider} ${old.machine}: gone (was ${old.outcome})`
          )
    for (const m of machines)
      for (const row of m.rows)
        for (const [name, value] of Object.entries(row.observed ?? {})) {
          const key = `${m.header.machine.label} ${row.provider} ${row.case} ${name}`
          const old = before.observed.find(item => item.key === key)
          if (old !== undefined && old.value !== value)
            changes.push(`${key}: ${old.value} → ${value}`)
        }
    lines.push(
      '',
      '## Changes since the previous table',
      '',
      ...(changes.length > 0 ? changes.map(line => `- ${line}`) : ['- none'])
    )
  }
  const flat = cells.flatMap(row => row.cells)
  const blocking = flat.filter(
    cell =>
      cell.outcome === 'fail' ||
      cell.outcome === 'not-run' ||
      (cell.outcome === 'not-on-account' && options.acceptAccount !== true)
  )
  lines.push(
    '',
    `## Release gate: ${blocking.length === 0 ? 'passes' : `blocked by ${blocking.length} cell(s)`}`,
    '',
    "A cell is the worst outcome of its cases, taking each case's latest row. Fail and not run block the gate, including guarantees with no case yet; not on this account blocks until accepted (--accept-account); known gaps and not supported do not block."
  )
  mkdirSync(options.out, { recursive: true })
  writeFileSync(join(options.out, 'table.md'), `${lines.join('\n')}\n`)
  writeFileSync(
    join(options.out, 'table.json'),
    JSON.stringify(
      {
        cells,
        observed: machines.flatMap(m =>
          m.rows.flatMap(row =>
            Object.entries(row.observed ?? {}).map(([name, value]) => ({
              key: `${m.header.machine.label} ${row.provider} ${row.case} ${name}`,
              value
            }))
          )
        ),
        changes
      },
      null,
      2
    )
  )
  return blocking.length === 0
}

// node dist/standard/guarantees.js collect <file.jsonl>... [--out dir] [--previous table.json] [--accept-account] [--not-run-reason text]
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2)
  if (command !== 'collect') {
    console.error(
      'Usage: guarantees.js collect <results.jsonl>... [--out dir] [--previous table.json] [--accept-account] [--not-run-reason text]'
    )
    process.exit(2)
  }
  const files: string[] = []
  const options: Parameters<typeof collect>[1] = {
    out: 'standard-results'
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--out') options.out = rest[++i] ?? options.out
    else if (arg === '--previous') {
      const previous = rest[++i]
      if (previous !== undefined) options.previous = previous
    } else if (arg === '--accept-account') options.acceptAccount = true
    else if (arg === '--not-run-reason') {
      const reason = rest[++i]
      if (reason !== undefined) options.notRunReason = reason
    } else if (arg !== undefined) files.push(arg)
  }
  const passes = collect(files, options)
  console.log(
    `${join(options.out, 'table.md')}: gate ${passes ? 'passes' : 'blocked'}`
  )
  process.exit(passes ? 0 : 1)
}
