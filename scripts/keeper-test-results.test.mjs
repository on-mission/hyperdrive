import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keeperTestResults } from './keeper-test-results.mjs'

const passing = 'test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out'

test('fails on a second suite even if another suite passed and Cargo exited zero', () => {
  assert.deepEqual(keeperTestResults(
    `${passing}\ntest result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured`
  ), {
    counts: { passed: 4, failed: 2, skipped: 1 },
    error: 'Keeper reported 2 failed tests.'
  })
})

test('rejects a FAILED suite without a failing test count', () => {
  const result = keeperTestResults(
    `${passing}\r\ntest result: FAILED. 0 passed; 0 failed; 0 ignored`
  )
  assert.equal(result.error, 'Keeper reported a failed suite.')
})

test('rejects a failing test count even if the suite says ok', () => {
  const result = keeperTestResults('test result: ok. 2 passed; 1 failed; 0 ignored')
  assert.equal(result.error, 'Keeper reported 1 failed tests.')
})

test('requires positive execution evidence from recognized suite summaries', () => {
  assert.equal(keeperTestResults(passing).error, null)
  assert.equal(keeperTestResults('test result: ok. 0 passed; 0 failed; 1 ignored').error,
    'Keeper ran zero passing tests.')
  assert.throws(() => keeperTestResults(`${passing}\ntest result: FAILED.`),
    /Unrecognized Keeper test result/)
})
