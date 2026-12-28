import { afterEach, expect, test } from 'vitest'
import { processEnvironmentCopy } from '../index.js'

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const name = 'Hyper_Case_Probe'

afterEach(() => {
  delete process.env[name]
  if (hostPlatform !== undefined)
    Object.defineProperty(process, 'platform', hostPlatform)
})

const pretend = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform
  })
}

test('the environment copy upper-cases names on Windows and nowhere else', () => {
  process.env[name] = 'value'
  pretend('win32')
  expect(processEnvironmentCopy()).toMatchObject({ HYPER_CASE_PROBE: 'value' })
  expect(processEnvironmentCopy()).not.toHaveProperty(name)
  pretend('linux')
  expect(processEnvironmentCopy()).toMatchObject({ [name]: 'value' })
  expect(processEnvironmentCopy()).not.toHaveProperty('HYPER_CASE_PROBE')
})
