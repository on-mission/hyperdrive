import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { limitsFrom } from '../account.js'
import { createAntigravityServices } from '../services.js'

vi.mock('../history.js', () => ({
  readAntigravityHistory: async () => ({
    records: [],
    sources: [
      {
        provider: 'antigravity',
        folders: ['Antigravity local history'],
        found: true,
        unlistedFolders: 0,
        files: 1,
        filesSkipped: 0,
        filesFromCache: 0,
        unreadableFiles: 0,
        failedFiles: 0,
        records: 0,
        duplicates: 0,
        malformed: 0,
        pending: 0,
        earliestAt: null,
        durationMs: 0
      }
    ]
  })
}))

const report = (groups: unknown): string =>
  JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups } }
  })

// The shape `agy usage --json` 1.5.22 gives a personal account, as recorded
// in T3 Code's antigravityUsageLimits.test.ts (MIT).
const personalReport = report([
  {
    name: 'Gemini Models',
    buckets: [
      {
        id: 'gemini-weekly',
        name: 'Weekly Limit Remaining',
        window: 'weekly',
        remaining_fraction: 0.4327886402606964,
        reset_time: '2026-12-08T06:54:52Z'
      },
      {
        id: 'gemini-5h',
        name: 'Five Hour Limit Remaining',
        window: '5h',
        remaining_fraction: 0,
        reset_time: '2026-12-02T20:37:12Z'
      }
    ]
  },
  {
    name: 'Claude and GPT models',
    buckets: [
      {
        id: '3p-5h',
        name: 'Five Hour Limit Remaining',
        window: '5h',
        remaining_fraction: 1,
        reset_time: '1970-01-01T00:00:00Z'
      }
    ]
  }
])

/** Services on a signed-in stand-in whose `agy usage` answers as given. */
const servicesWith = async (usage: {
  stdout: string
  stderr: string
  status: number
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'hyper-agy-limits-'))
  const source = `const usage = ${JSON.stringify(usage)};
if (process.argv.includes('--version')) { console.log('1.6.4'); process.exit(0); }
if (process.argv[2] === 'conversations' && process.argv[3] === 'clean') {
  const id = process.argv.at(-1);
  if (process.argv.includes('--help')) { console.log('Usage: conversations clean [id...]'); process.exit(0); }
  if (process.argv.includes('--dry-run')) { console.log(['Matched 1 conversation(s) to delete (416.0 KB on disk):','  ID                                    SIZE      MODIFIED    ROLE  TITLE','  ' + id + '  416.0 KB  2026-12-29  main  (untitled)','','Dry run only; no changes made.'].join('\\n')); process.exit(0); }
  if (process.argv.includes('--yes')) process.exit(0);
  process.exit(1);
}
if (process.argv.includes('usage')) {
  process.stdout.write(usage.stdout);
  process.stderr.write(usage.stderr);
  process.exitCode = usage.status;
} else {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    const result = method === 'session/new' ? { sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } : {};
    if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
}
`
  const services = createAntigravityServices({
    clientName: 'test',
    executable: nodeStandIn(join(dir, 'agy'), { source })
  })
  onTestFinished(async () => {
    await services.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return services
}

describe('Antigravity account limits', () => {
  test("labels each personal window with agy's own group name", async () => {
    const services = await servicesWith({
      stdout: personalReport,
      stderr: '',
      status: 0
    })
    const answer = await services.account.limits(new AbortController().signal)
    if (answer.kind !== 'read') throw new Error(`limits were ${answer.kind}`)
    expect(
      answer.limits.windows.map(({ name, label, windowMinutes, resetsAt }) => ({
        name,
        label,
        windowMinutes,
        resetsAt
      }))
    ).toEqual([
      {
        name: 'gemini-weekly',
        label: { text: 'Gemini Models' },
        windowMinutes: 10_080,
        resetsAt: Date.parse('2026-12-08T06:54:52Z')
      },
      {
        name: 'gemini-5h',
        label: { text: 'Gemini Models' },
        windowMinutes: 300,
        resetsAt: Date.parse('2026-12-02T20:37:12Z')
      },
      {
        name: '3p-5h',
        label: { text: 'Claude and GPT models' },
        windowMinutes: 300,
        // agy gives the Unix epoch for a window that has not started.
        resetsAt: null
      }
    ])
    expect(answer.limits.windows[0]?.usedPercent).toBeCloseTo(56.72, 2)
    expect(answer.limits.windows[1]?.usedPercent).toBe(100)
    expect(answer.limits.windows[2]?.usedPercent).toBe(0)
  })

  test('a group without a name leaves its windows unlabelled', () => {
    const limits = limitsFrom(
      report([{ buckets: [{ id: 'gemini-5h' }] }]),
      null,
      0
    )
    expect(limits?.windows).toMatchObject([{ name: 'gemini-5h', label: null }])
  })

  test('an Enterprise account without a quota summary reports no limits', async () => {
    const services = await servicesWith({
      stdout: '',
      stderr: 'Error: no quota summary is available for this account\n',
      status: 1
    })
    expect(await services.account.limits(new AbortController().signal)).toEqual(
      { kind: 'not-reported' }
    )
  })

  test('retains separate 5-hour and weekly usage with their reset times', () => {
    const fetchedAt = 1_765_440_000_000
    expect(
      limitsFrom(
        report([
          {
            name: 'Gemini',
            buckets: [
              {
                id: 'gemini-session',
                window: '5h',
                remaining_fraction: 0.25,
                reset_time: '2026-12-12T01:02:03Z'
              }
            ]
          },
          {
            name: 'Claude/GPT',
            buckets: [
              {
                id: 'claude-week',
                window: 'weekly',
                remaining_fraction: 0.5,
                reset_time: '2026-12-18T10:00:00+02:00'
              }
            ]
          }
        ]),
        'Pro',
        fetchedAt
      )
    ).toMatchObject({
      plan: 'Pro',
      credits: null,
      raw: { status: 'SUCCESS' },
      windows: [
        {
          name: 'gemini-session',
          usedPercent: 75,
          resetsAt: Date.parse('2026-12-12T01:02:03Z'),
          windowMinutes: 300,
          status: null,
          fetchedAt
        },
        {
          name: 'claude-week',
          usedPercent: 50,
          resetsAt: Date.parse('2026-12-18T08:00:00Z'),
          windowMinutes: 10_080,
          status: null,
          fetchedAt
        }
      ]
    })
  })
})
