import { expect, test } from 'vitest'
import {
  pinnedGrokVersion,
  readVersionToken,
  supportedGrokRange
} from '../version.js'

const unifiedLine = 'grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]\n'

test('the 2.x version line is the first number, not public 1.0.116', () => {
  expect(readVersionToken(unifiedLine)).toBe('2.0.25')
  expect(readVersionToken(unifiedLine)).not.toBe('1.0.116')
})

test('the install offer pins 1.0.116 inside 1.0.104 up to 3', () => {
  expect(pinnedGrokVersion).toBe('1.0.116')
  expect(supportedGrokRange).toBe('>= 1.0.104 <3.0.0')
})
