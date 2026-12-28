import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { testTempRoot } from '../../test/temp-root.js'
import { cellOf, collect, guarantees, type ResultRow } from '../guarantees.js'

const row = (
  name: string,
  outcome: ResultRow['outcome'],
  extra: Partial<ResultRow> = {}
): ResultRow => ({
  case: name,
  provider: 'p',
  outcome,
  ms: 1000,
  leftovers: [],
  ...extra
})
const guarantee = (id: string) => {
  const found = guarantees.find(item => item.id === id)
  if (found === undefined) throw new Error(id)
  return found
}

test('a cell is the worst outcome of its cases, and not supported only when all are', () => {
  const b4 = guarantee('B4')
  expect(
    cellOf(b4, 'p', [row('steer', 'pass'), row('vendor-steer', 'fail')]).outcome
  ).toBe('fail')
  expect(
    cellOf(b4, 'p', [row('steer', 'pass'), row('vendor-steer', 'known-gap')])
      .outcome
  ).toBe('known-gap')
  expect(
    cellOf(b4, 'p', [
      row('steer', 'pass'),
      row('vendor-steer', 'not-supported')
    ]).outcome
  ).toBe('pass')
  expect(cellOf(b4, 'p', [row('steer', 'pass')]).outcome).toBe('not-run')
  expect(cellOf(guarantee('A2'), 'p', []).outcome).toBe('not-run')
})

test('E1 fails on any case that left a process, and counts only checked rows', () => {
  const e1 = guarantee('E1')
  expect(
    cellOf(e1, 'p', [row('reply', 'fail', { leftovers: null })]).outcome
  ).toBe('not-run')
  expect(
    cellOf(e1, 'p', [row('reply', 'pass'), row('stop', 'pass')]).outcome
  ).toBe('pass')
  // A rerun's clean row replaces the earlier leftover.
  expect(
    cellOf(e1, 'p', [
      row('stop', 'fail', { leftovers: [42] }),
      row('stop', 'pass', { leftovers: [] })
    ]).outcome
  ).toBe('pass')
  const left = cellOf(e1, 'p', [
    row('reply', 'pass'),
    row('stop', 'fail', { leftovers: [42] })
  ])
  expect(left).toEqual({ outcome: 'fail', reasons: ['stop: left 42'] })
})

test('collect writes the table and gates on fail and not run', async () => {
  const root = await mkdtemp(join(testTempRoot(), 'hyper-guarantees-'))
  try {
    const file = join(root, 'm.jsonl')
    const header = {
      machine: {
        label: 'darwin-arm64',
        os: 'darwin',
        arch: 'arm64',
        osVersion: '1',
        node: 'v24',
        hyper: 'abc'
      },
      providers: { p: '1.0' },
      startedAt: 'now'
    }
    await writeFile(
      file,
      [header, row('reply', 'pass', { observed: { 'host tools': 'live-now' } })]
        .map(item => JSON.stringify(item))
        .join('\n')
    )
    expect(collect([file], { out: root })).toBe(false)
    const table = await readFile(join(root, 'table.md'), 'utf8')
    expect(table).toContain('| B1 | startSession answers | pass |')
    expect(table).toContain('host tools: live-now')
    expect(table).toContain('## Release gate: blocked')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
