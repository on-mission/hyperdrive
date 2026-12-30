import { execFileSync, fork } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { beforeAll, expect, inject, test } from 'vitest'
import { createSessionManager } from '../index.js'
import { leaseKeeper } from '../test/keeper-lease.mjs'
import { testTempRoot } from '../test/temp-root.js'
import { retainFailure } from './failure-evidence.js'
import {
  appendResult,
  knownGaps,
  type Outcome,
  outcomeSchema,
  resultsFile,
  writeHeader
} from './guarantees.js'
import { standardKeeper } from './keeper.js'
import { gone, kill, orphansOf, type ProcessRecord, recordOf } from './os.js'
import { providers } from './providers.js'

const selected = [
  ...new Set(
    (process.env['HYPER_STANDARD_LIVE'] ?? '')
      .split(',')
      .map(id => id.trim())
      .filter(Boolean)
  )
]
const keeperSource =
  standardKeeper().keeperBinary ?? inject('hyperKeeperBinary')
const caseKeeper = () => {
  if (keeperSource === null) throw Error('Keeper is unavailable')
  return leaseKeeper(keeperSource)
}
const runner = fileURLToPath(
  new URL('../../dist/standard/run.js', import.meta.url)
)
const mcp = fileURLToPath(new URL('./mcp.fixture.mjs', import.meta.url))
process.env['HYPER_STANDARD_COMMANDS'] = fileURLToPath(
  new URL('./commands/', import.meta.url)
)
// Each case's deadline; idle waits HYPER_STANDARD_IDLE_MS first.
const deadlineOf = (name: string) =>
  name === 'idle'
    ? Number(process.env['HYPER_STANDARD_IDLE_MS'] ?? 600_000) + 180_000
    : 180_000
const twoHosts = new Set(['detach', 'kill', 'queue', 'approval-kill', 'many'])

// Account limits this machine declares, as provider:feature (e.g.
// antigravity:host-tools): cases that need the feature are "not on this
// account" there instead of running.
const accountLimits = new Set(
  (process.env['HYPER_STANDARD_ACCOUNT_LIMITS'] ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
)
const needs: Readonly<Record<string, readonly string[]>> = {
  'host-tools': ['live-tools', 'inputs']
}
const accountLimit = (id: string, name: string) =>
  Object.entries(needs).find(
    ([feature, cases]) =>
      cases.includes(name) && accountLimits.has(`${id}:${feature}`)
  )?.[0]

// The parts a case reports as their own results (<case>:<part>).
const caseParts: Readonly<Record<string, readonly string[]>> = {
  conversation: ['fork', 'reads', 'live-reader', 'switch'],
  commands: ['without-session', 'late-skill']
}

// How long a recorded process may take to finish exiting after its case
// returned. Short, so a command left running is still caught while it runs.
const leftoverGraceMs = 5_000

/**
 * The recorded processes that are still not gone when the grace, which
 * began at `startedAt`, is over, with how long each was watched. Returns
 * as soon as all are gone: a case that left nothing waits for nothing.
 */
const survivors = async (
  records: Iterable<ProcessRecord>,
  startedAt: number,
  deadline: AbortSignal
): Promise<{ pid: number; watchedMs: number }[]> => {
  let remaining = [...records]
  for (;;) {
    const still: ProcessRecord[] = []
    for (const record of remaining)
      if (!(await gone(record))) still.push(record)
    remaining = still
    if (remaining.length === 0 || deadline.aborted) break
    await delay(20, undefined, { signal: deadline }).catch(() => undefined)
  }
  const watchedMs = Date.now() - startedAt
  return remaining.map(({ pid }) => ({ pid, watchedMs }))
}

const label = (ids: readonly string[], name: string) => {
  const standIns = ids.filter(id => providers[id]?.standIn)
  const suffix = standIns.length > 0 ? ` (stand-in: ${standIns.join(',')})` : ''
  return `standard ${ids.join(',')} ${name}${suffix}`
}

const run = async (ids: readonly string[], name: string) => {
  const startedAt = Date.now()
  // What a case observed about the provider, shown on its result line.
  const observed: string[] = []
  const declinedRequests: string[] = []
  // Parts of a case with their own result (a row each, as <case>:<part>).
  const parts: { name: string; outcome: Outcome; reason?: string }[] = []
  const record = (
    outcome: Outcome,
    extra: {
      reason?: string
      leftovers?: number[] | null
      evidence?: string
    } = {}
  ) => {
    for (const provider of ids)
      appendResult({
        case: name,
        provider,
        outcome,
        ms: Date.now() - startedAt,
        // null: nothing was checked (E1 counts only checked rows).
        leftovers: extra.leftovers ?? null,
        ...(extra.reason === undefined ? {} : { reason: extra.reason }),
        ...(extra.evidence === undefined ? {} : { evidence: extra.evidence }),
        ...(declinedRequests.length === 0 ? {} : { declinedRequests }),
        ...(observed.length === 0
          ? {}
          : {
              observed: Object.fromEntries(
                observed.map(item => {
                  const at = item.indexOf(': ')
                  return [item.slice(0, at), item.slice(at + 2)]
                })
              )
            })
      })
  }
  const limited =
    ids.length === 1 ? accountLimit(ids[0] ?? '', name) : undefined
  if (limited !== undefined) {
    console.log(`${label(ids, name)}: not on this account (${limited})`)
    record('not-on-account', { reason: limited })
    return
  }
  for (const id of ids)
    expect(
      Object.hasOwn(providers, id),
      `Unknown standard provider: ${id}`
    ).toBe(true)
  const display = label(ids, name)
  const root = await mkdtemp(
    join(process.env['HYPER_STANDARD_ROOT'] ?? testTempRoot(), 'hs-')
  )
  const keeper = await caseKeeper()
  // The agent and Keeper of each session, and every process under the run's
  // Keepers as the runner reported it: each must be gone after the case.
  const processes = new Map<number, ProcessRecord>()
  // By pid and start: a reused pid is another process.
  const tree = new Map<string, ProcessRecord>()
  const treeKey = (record: ProcessRecord) =>
    `${record.pid} ${JSON.stringify(record.start)}`
  const reading: Promise<void>[] = []
  let failure: { error: unknown } | undefined
  const caseConsole: string[] = []
  let lastStage: string | undefined
  let unsupported: string | undefined
  const left: number[] = []
  // How long each leftover was watched before it was called one.
  const watched: string[] = []
  // Whether the leftover check ran in full (agent-died and keeper-died skip
  // the tree for the killed harness's own shell).
  let checked = false
  const signal = AbortSignal.timeout(deadlineOf(name))
  // What the case declared about itself: not supported (by the provider's
  // own declaration), not run (with why), or not on this account.
  let declared: { outcome: Outcome; reason: string } | undefined
  let modelUnconfirmed = false
  const invoke = (side?: string) =>
    new Promise<boolean>((resolve, reject) => {
      const child = fork(
        runner,
        [name, root, ids.join(','), mcp, ...(side === undefined ? [] : [side])],
        {
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          env: { ...process.env, HYPER_KEEPER_BINARY: keeper.binary }
        }
      )
      const timeout = () => child.kill('SIGKILL')
      if (signal.aborted) timeout()
      else signal.addEventListener('abort', timeout, { once: true })
      let diagnostic = ''
      let killedAtBarrier = false
      let approvalUnavailable = false
      child.stderr?.on('data', chunk => {
        diagnostic += String(chunk)
      })
      child.stdout?.on('data', chunk => {
        diagnostic += String(chunk)
      })
      child.on(
        'message',
        (message: {
          type: string
          agent: number
          keeper: number
          reason?: string
          records?: ProcessRecord[]
          name?: string
          value?: string
          outcome?: string
        }) => {
          if (message.type === 'observed')
            observed.push(`${message.name}: ${message.value}`)
          if (
            message.type === 'declined-request' &&
            message.value !== undefined
          ) {
            declinedRequests.push(message.value)
            const line = `${display}: ${message.value}`
            diagnostic += `${line}\n`
            console.log(line)
          }
          if (
            message.type === 'stage' &&
            message.name !== undefined &&
            message.value !== undefined
          ) {
            lastStage = `${message.name} ${message.value}`
            const line = `${display}: ${lastStage}`
            diagnostic += `${line}\n`
            console.log(line)
          }
          const outcome = outcomeSchema.safeParse(message.outcome)
          if (message.type === 'part' && message.name !== undefined)
            parts.push({
              name: message.name,
              outcome: outcome.success ? outcome.data : 'fail',
              ...(message.reason === undefined
                ? {}
                : { reason: message.reason })
            })
          if (message.type === 'outcome' && outcome.success)
            declared = {
              outcome: outcome.data,
              reason: message.reason ?? ''
            }
          if (message.type === 'model-unconfirmed') modelUnconfirmed = true
          if (message.type === 'approval-unavailable')
            approvalUnavailable = true
          if (message.type === 'barrier') {
            killedAtBarrier = child.kill('SIGKILL')
          }
          if (message.type === 'processes')
            for (const pid of [message.agent, message.keeper])
              reading.push(
                recordOf(pid).then(record => {
                  if (record !== undefined) processes.set(pid, record)
                })
              )
          if (message.type === 'tree')
            for (const record of message.records ?? [])
              tree.set(treeKey(record), record)
        }
      )
      child.once('error', reject)
      child.once('close', (code, exitSignal) => {
        signal.removeEventListener('abort', timeout)
        caseConsole.push(
          `[${side ?? 'case'}] exit ${code ?? exitSignal}\n${diagnostic}`
        )
        const expectsKill =
          side === 'a' &&
          (name === 'kill' ||
            (name === 'approval-kill' && !approvalUnavailable))
        if (
          expectsKill ? killedAtBarrier && exitSignal === 'SIGKILL' : code === 0
        )
          resolve(!approvalUnavailable)
        else
          reject(
            new Error(
              `${name} ${side ?? ''} exited with ${code ?? exitSignal}\n${diagnostic}`
            )
          )
      })
    })
  try {
    if (twoHosts.has(name)) {
      if (await invoke('a')) await invoke('b')
      else unsupported = 'no cautious permission to ask with'
    } else if (!(await invoke()))
      unsupported = 'no cautious permission to ask with'
    await Promise.all(reading)
    // A leftover is anything not proven gone: a failed read is not proof.
    // A process can still be on its way out when the case returns, so each
    // is watched until it is gone, for one short grace after the case.
    const checkedAt = Date.now()
    const grace = AbortSignal.any([
      signal,
      AbortSignal.timeout(leftoverGraceMs)
    ])
    const watch = async (records: Iterable<ProcessRecord>) => {
      for (const { pid, watchedMs } of await survivors(
        records,
        checkedAt,
        grace
      ))
        if (!left.includes(pid)) {
          left.push(pid)
          watched.push(`${pid} for ${watchedMs} ms`)
        }
    }
    await watch(processes.values())
    // A killed harness cannot reap its shell command. The process identities
    // above still prove that Hyper stopped the harness and the keeper.
    if (name !== 'agent-died' && name !== 'keeper-died') {
      await watch(tree.values())
      // Children of recorded processes that ended (Windows keeps the dead
      // parent's pid): they outlived what started them.
      const orphans = await orphansOf([...tree.values(), ...processes.values()])
      for (const orphan of orphans) tree.set(treeKey(orphan), orphan)
      await watch(orphans)
      checked = true
    }
    expect(
      left,
      `Processes left after close${watched.length === 0 ? '' : ` (still there after the grace: ${watched.join(', ')})`}`
    ).toEqual([])
    const leftovers = checked ? left : null
    const gap = knownGaps.find(
      item => ids.includes(item.provider) && item.case === name
    )
    if (declared === undefined)
      record(unsupported === undefined ? 'pass' : 'not-supported', {
        leftovers,
        ...(unsupported === undefined ? {} : { reason: unsupported })
      })
    else
      record(
        gap !== undefined && declared.outcome === 'not-run'
          ? 'known-gap'
          : declared.outcome,
        { leftovers, reason: gap?.reason ?? declared.reason }
      )
    for (const item of parts)
      for (const provider of ids)
        appendResult({
          case: `${name}:${item.name}`,
          provider,
          outcome: item.outcome,
          ms: 0,
          leftovers: null,
          ...(item.reason === undefined ? {} : { reason: item.reason })
        })
    console.log(
      declared === undefined
        ? `${display}: passed${modelUnconfirmed ? ' (model not confirmed by the harness)' : ''}${observed.length > 0 ? ` (${observed.join(', ')})` : ''}`
        : `${display}: ${declared.outcome} (${declared.reason})`
    )
  } catch (error) {
    failure = { error }
    console.error(`${display}: failed`)
    if (!signal.aborted) await invoke('cleanup').catch(() => undefined)
    throw error
  } finally {
    await Promise.allSettled(reading)
    for (const record of [...tree.values(), ...processes.values()].reverse())
      await kill(record)
    await keeper.stop()
    let evidence: string | undefined
    if (failure !== undefined) {
      const { error } = failure
      const lines = String(
        error instanceof Error ? error.message : error
      ).split('\n')
      const reason =
        signal.aborted && lastStage !== undefined
          ? `Timed out after ${lastStage}`
          : (lines.find(line =>
              /AssertionError|HyperFailure|Timed out|declined an unexpected|Could not decline unexpected/.test(
                line
              )
            ) ??
            lines[0] ??
            'failed')
      evidence = await retainFailure(
        resultsFile(),
        root,
        [display, ...caseConsole, reason, ''].join('\n')
      ).catch(error => {
        console.error(`${display}: could not retain failure evidence`, error)
        return root
      })
      record('fail', {
        reason: reason.slice(0, 200),
        leftovers: checked ? left : null,
        evidence
      })
      // Report the parts the case reached even when a later stage failed.
      for (const partName of caseParts[name] ?? [])
        for (const provider of ids) {
          const reported = parts.find(item => item.name === partName)
          appendResult({
            case: `${name}:${partName}`,
            provider,
            outcome: reported?.outcome ?? 'fail',
            ms: 0,
            leftovers: null,
            reason: reported?.reason ?? 'the case failed before this part'
          })
        }
      console.log(`Retained failure evidence (${display}): ${evidence}`)
    }
    if (
      evidence === root ||
      declared !== undefined ||
      process.env['HYPER_KEEP_STANDARD_RECORDS'] === '1'
    )
      console.log(`Retained standard record (${display}): ${root}`)
    else await rm(root, { recursive: true, force: true })
  }
}

if (selected.length === 0)
  test.skip('standard live suite (set HYPER_STANDARD_LIVE)', () => {})
else
  beforeAll(async () => {
    // This machine's results file starts with what it ran: OS, Hyper and
    // each provider's harness version as status() reports it.
    const root = await mkdtemp(join(testTempRoot(), 'hs-status-'))
    const versions: Record<string, string> = {}
    const keeper = await caseKeeper()
    try {
      for (const id of selected) await providers[id]?.prepare?.(root)
      const manager = await createSessionManager({
        dataDirectory: root,
        keeperBinary: keeper.binary,
        providers: selected.flatMap(id => providers[id]?.create(root) ?? [])
      })
      try {
        for (const id of selected) {
          const status = await manager
            .status({ providerId: id })
            .catch(() => undefined)
          versions[id] =
            status !== undefined && 'version' in status && status.version
              ? String(status.version)
              : 'unknown'
        }
      } finally {
        await manager.close()
      }
    } finally {
      await keeper.stop()
      await rm(root, { recursive: true, force: true })
    }
    const hyper =
      process.env['HYPER_STANDARD_HYPER'] ??
      (() => {
        try {
          return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
            encoding: 'utf8'
          }).trim()
        } catch {
          return 'unknown'
        }
      })()
    writeHeader(hyper, versions)
  }, 120_000)
for (const id of selected) {
  for (const name of [
    'reply',
    'helper',
    'inputs',
    'live-tools',
    'detach',
    'kill',
    'reopen',
    'agent-died',
    'keeper-died',
    'close-busy',
    'queue',
    'stop',
    'steer',
    'vendor-steer',
    'approval',
    'approval-note',
    'folder-trust',
    'approval-kill',
    'question',
    'tools',
    'turn-diff',
    'tool-image',
    'tool-ui',
    'selection',
    'status',
    'signed-out',
    'limits',
    'usage-history',
    'commands',
    'skill-from-text',
    'idle',
    'open-holds',
    'delete',
    'queued-batch',
    'queued-command',
    'stop-after-send',
    'compact',
    'continue-turn',
    'goal',
    'migrate',
    'unlisted-model',
    'missing-model',
    'conversation'
  ])
    if (name === 'helper' && providers[id]?.noHelpers)
      test(label([id], name), () =>
        appendResult({
          case: name,
          provider: id,
          outcome: 'not-supported',
          reason: 'no helpers',
          ms: 0,
          leftovers: null
        })
      )
    else
      test.concurrent(
        label([id], name),
        () => run([id], name),
        deadlineOf(name) + 10_000
      )
}
// C7: takeover across releases, by Hyper's cross-build offline check
// (stand-in agents, real folds and Keepers, detach and kill, rollback),
// between the previous release's checkout (HYPER_STANDARD_PREVIOUS, built,
// with keeper/target/debug) and this one. One row per provider.
if (selected.length > 0)
  test('standard takeover (previous release)', async () => {
    const previous = process.env['HYPER_STANDARD_PREVIOUS']
    const write = (provider: string, outcome: Outcome, reason?: string) =>
      appendResult({
        case: 'takeover',
        provider,
        outcome,
        ms: 0,
        leftovers: null,
        ...(reason === undefined ? {} : { reason })
      })
    if (previous === undefined) {
      for (const id of selected)
        write(
          id,
          'not-run',
          'no previous release given (HYPER_STANDARD_PREVIOUS)'
        )
      return
    }
    const checkout = fileURLToPath(new URL('../../../../', import.meta.url))
    const result = await new Promise<{
      status: number | null
      signal: NodeJS.Signals | null
      output: string
    }>((resolve, reject) => {
      // IPC lets the offline driver detect a killed Vitest worker. The
      // driver's own leases still close when it is killed on timeout.
      const child = fork(
        join(checkout, 'packages/hyper/src/standard/cross-build/offline.mjs'),
        [previous, checkout],
        { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }
      )
      const timer = setTimeout(() => child.kill('SIGKILL'), 900_000)
      let output = ''
      for (const stream of [child.stdout, child.stderr])
        stream?.on('data', chunk => {
          output += String(chunk)
        })
      child.once('error', reject)
      child.once('close', (status, signal) => {
        clearTimeout(timer)
        resolve({ status, signal, output })
      })
    })
    const lines = result.output.split('\n')
    // A run that didn't finish says nothing about any provider: all fail.
    const failure =
      result.status === 0
        ? undefined
        : (lines.find(line => /fail|error/i.test(line)) ??
          `exit ${result.status ?? result.signal}`)
    for (const id of selected) {
      const mine = lines.filter(line => line.startsWith(`${id} `))
      // A reverse run across a store bump reports itself not run, not failed.
      const failed = mine.find(
        line => !line.endsWith(' passed') && !line.includes(': not run (')
      )
      if (failure !== undefined || failed !== undefined)
        write(id, 'fail', (failed ?? failure ?? '').slice(0, 200))
      else if (mine.length === 0)
        write(id, 'not-run', 'not covered by the cross-build check')
      else write(id, 'pass', 'stand-in agents, real folds and Keepers')
    }
    expect(result.status, lines.slice(-20).join('\n')).toBe(0)
  }, 960_000)
if (selected.length > 0)
  test.concurrent(
    label(selected, 'many'),
    () => run(selected, 'many'),
    deadlineOf('many') + 10_000
  )
