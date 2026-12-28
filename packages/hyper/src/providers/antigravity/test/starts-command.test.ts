import { expect, test } from 'vitest'
import { antigravityStartsCommand } from '../commands.js'

// Each case as agy 1.6.4 handled it in a live run (first text block).
test.each([
  ['/plan', true],
  ['/plan Answer with ONE.', true],
  ['  /agy-customizations Answer with ONE.', true],
  ['Answer with ONE. /plan', true],
  ['Use no tools. /plan Answer with ONE.', true],
  ['Answer with ONE.\n/plan', true],
  ['Answer with ONE.', false],
  ['Answer with ONE. Ignore the folder docs/plan here.', false],
  ['Answer with ONE. /plan.', false],
  ['/plan, Answer with ONE.', false],
  ['Answer with ONE. (/plan)', false]
])('%j runs a command: %s', (text, runs) => {
  expect(antigravityStartsCommand(text)).toBe(runs)
})
