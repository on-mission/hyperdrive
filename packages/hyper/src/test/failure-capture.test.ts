import { expect, test } from 'vitest'
import { captureThrownError } from '../failure.js'
import { awkwardError } from './failure-capture.fixture.js'

test('a bad SDK error field leaves the remaining evidence intact', () => {
  const { error, cause, shared } = awkwardError()

  expect(captureThrownError(error)).toEqual({
    name: 'Error',
    message: 'outer',
    stack: error.stack,
    count: '9007199254740993',
    shared,
    same: shared,
    brokenGetter: 'Error: bad getter',
    brokenJson: 'unwritable JSON',
    cause: {
      name: 'Error',
      message: 'inner',
      stack: cause.stack,
      cause: {
        data: 'keep this',
        origin: 'Error: inner',
        self: '[object Object]'
      }
    },
    circular: {
      data: 'keep this',
      origin: {
        name: 'Error',
        message: 'inner',
        stack: cause.stack,
        cause: '[object Object]'
      },
      self: '[object Object]'
    }
  })
})
