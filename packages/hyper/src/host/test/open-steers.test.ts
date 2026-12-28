import { expect, test } from 'vitest'
import { createOpenSteers } from '../agent/open-steers.js'

test.each([
  false,
  true
])('only stopped, accepted, unechoed steers are unconfirmed (mayStaySilent=%s)', mayStaySilent => {
  const steers = createOpenSteers({
    hasCompletedTurn: () => false,
    mayStaySilent
  })
  steers.submitted('normal', 'turn')
  steers.accepted('normal')
  expect(steers.unconfirmedAt(['turn'])).toEqual([])
  steers.delivered('normal', 'turn')
  steers.submitted('late', 'other')
  steers.accepted('late')
  steers.submitted('waiting', 'turn')
  steers.stopIntent('stop')
  expect(steers.unconfirmedAt(['turn'])).toEqual([])
  expect(steers.unconfirmedAt(['other'])).toEqual(mayStaySilent ? ['late'] : [])
  steers.turnCompleted('other')
  expect(steers.unconfirmedAt(['other'])).toEqual([])
})

test('a Stop after turn completion returns an accepted silent steer', () => {
  const steers = createOpenSteers({
    hasCompletedTurn: () => true,
    mayStaySilent: true
  })
  steers.submitted('message', 'turn')
  steers.accepted('message')
  expect(steers.stopIntent('stop')).toEqual(['message'])
  expect(steers.stopIntent('stop')).toEqual([])
})
