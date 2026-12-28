export const awkwardError = (
  ErrorType: ErrorConstructor | typeof Error = Error
) => {
  const circular: Record<string, unknown> = { data: 'keep this' }
  circular['self'] = circular
  const shared = { field: 'shared' }
  const cause = Object.assign(new Error('inner', { cause: circular }), {
    stack: 'inner stack'
  })
  circular['origin'] = cause
  const error = Object.assign(new ErrorType('outer', { cause }), {
    stack: 'outer stack',
    circular,
    count: 9007199254740993n,
    shared,
    same: shared,
    brokenJson: {
      toString: () => 'unwritable JSON',
      toJSON: () => {
        throw new Error('bad toJSON')
      }
    }
  })
  Object.defineProperty(error, 'brokenGetter', {
    enumerable: true,
    get: () => {
      throw new Error('bad getter')
    }
  })

  return { error, cause, shared }
}
