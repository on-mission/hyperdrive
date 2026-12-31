export type Operation =
  | ['value', number, unknown]
  | ['new', number, 'array' | 'object' | 'map' | 'set' | 'string']
  | ['chunk', number, string]
  | ['join', number]
  | ['put', number, number, number]

export const chunkLength = 32 * 1024

/** Flatten a checkpoint so no single structured-clone message carries a large record. */
export function* checkpointOperations(value: unknown): Generator<Operation> {
  let next = 0
  const objects = new WeakMap<object, number>()
  function* visit(value: unknown): Generator<Operation, number> {
    if (value !== null && typeof value === 'object') {
      const existing = objects.get(value)
      if (existing !== undefined) return existing
      const id = next++
      objects.set(value, id)
      if (value instanceof Map) {
        yield ['new', id, 'map']
        for (const [key, child] of value)
          yield ['put', id, yield* visit(key), yield* visit(child)]
      } else if (value instanceof Set) {
        yield ['new', id, 'set']
        for (const child of value) {
          const ref = yield* visit(child)
          yield ['put', id, ref, ref]
        }
      } else {
        yield ['new', id, Array.isArray(value) ? 'array' : 'object']
        for (const key in value)
          if (Object.hasOwn(value, key))
            yield [
              'put',
              id,
              yield* visit(key),
              yield* visit(Reflect.get(value, key))
            ]
      }
      return id
    }
    const id = next++
    if (typeof value === 'string' && value.length > chunkLength) {
      yield ['new', id, 'string']
      for (let offset = 0; offset < value.length; offset += chunkLength)
        yield ['chunk', id, value.slice(offset, offset + chunkLength)]
      yield ['join', id]
    } else yield ['value', id, value]
    return id
  }
  yield* visit(value)
}

export function applyOperations(
  refs: unknown[],
  operations: readonly Operation[]
): void {
  for (const [kind, id, a, b] of operations) {
    const ref = refs[id]
    if (kind === 'value') refs[id] = a
    else if (kind === 'new')
      refs[id] =
        a === 'map'
          ? new Map()
          : a === 'set'
            ? new Set()
            : a === 'object'
              ? {}
              : a === 'array'
                ? []
                : ''
    else if (kind === 'chunk') refs[id] = String(ref) + a
    else if (kind === 'put') {
      if (ref instanceof Map) ref.set(refs[a], refs[b])
      else if (ref instanceof Set) ref.add(refs[a])
      else
        Object.defineProperty(ref, refs[a] as PropertyKey, {
          value: refs[b],
          enumerable: true,
          writable: true,
          configurable: true
        })
    }
  }
}
