import { deserialize } from 'node:v8'

const marker = Buffer.from('HYPJ')
const version = 1
const plain = 0
const tagged = 1
const tagKey = '$hyper'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const invalidTag = (): never => {
  throw new Error('Invalid portable session value tag.')
}

const restore = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(restore)
  const record = value as Record<string, unknown>
  if (!Object.hasOwn(record, tagKey)) {
    for (const key of Object.keys(record)) record[key] = restore(record[key])
    return record
  }
  const tag = record[tagKey]
  if (
    !Array.isArray(tag) ||
    tag.length !== 2 ||
    Object.keys(record).length !== 1
  )
    return invalidTag()
  const [kind, data] = tag
  switch (kind) {
    case 'undefined':
      return data === null ? undefined : invalidTag()
    case 'buffer':
    case 'bytes': {
      if (typeof data !== 'string') return invalidTag()
      const bytes = Buffer.from(data, 'base64')
      if (bytes.toString('base64') !== data) return invalidTag()
      return kind === 'buffer' ? bytes : new Uint8Array(bytes)
    }
    case 'map':
    case 'object': {
      if (!Array.isArray(data)) return invalidTag()
      const entries = data.map(pair => {
        if (!Array.isArray(pair) || pair.length !== 2) return invalidTag()
        if (kind === 'object' && typeof pair[0] !== 'string')
          return invalidTag()
        return [restore(pair[0]), restore(pair[1])] as const
      })
      return kind === 'map'
        ? new Map(entries)
        : Object.fromEntries(entries as readonly (readonly [string, unknown])[])
    }
    case 'set':
      return Array.isArray(data) ? new Set(data.map(restore)) : invalidTag()
    case 'number':
      return data === '-0' ||
        data === 'NaN' ||
        data === 'Infinity' ||
        data === '-Infinity'
        ? Number(data)
        : invalidTag()
    case 'date':
      return typeof data === 'number' || data === null
        ? new Date(data === null ? NaN : data)
        : invalidTag()
    case 'bigint':
      return typeof data === 'string' && /^-?\d+$/.test(data)
        ? BigInt(data)
        : invalidTag()
    case 'error': {
      if (!Array.isArray(data) || (data.length !== 3 && data.length !== 4))
        return invalidTag()
      const [name, message, stack] = data
      if (
        typeof name !== 'string' ||
        typeof message !== 'string' ||
        (typeof stack !== 'string' && stack !== null)
      )
        return invalidTag()
      const result = new Error(
        message,
        data.length === 4 ? { cause: restore(data[3]) } : undefined
      )
      if (result.name !== name)
        Object.defineProperty(result, 'name', {
          value: name,
          writable: true,
          configurable: true
        })
      if (stack === null) delete result.stack
      else result.stack = stack
      return result
    }
    default:
      return invalidTag()
  }
}

const legacyWireVersion = (bytes: Uint8Array): number | undefined => {
  if (bytes[0] !== 0xff) return undefined
  let value = 0
  for (let index = 1; index <= 5 && index < bytes.length; index++) {
    const byte = bytes[index]!
    value += (byte & 0x7f) * 128 ** (index - 1)
    if (byte < 0x80) return value
  }
  return undefined
}

export const decodeSavedValue = (bytes: Uint8Array): unknown => {
  if (!marker.every((byte, index) => bytes[index] === byte)) {
    try {
      return deserialize(bytes)
    } catch (error) {
      const version = legacyWireVersion(bytes)
      if (version === undefined) throw error
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`V8 wire format ${version}: ${reason}`, { cause: error })
    }
  }
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const [format, lane] = buffer.subarray(marker.length, marker.length + 2)
  if (format !== version || (lane !== plain && lane !== tagged))
    throw new Error(
      `Unsupported portable session value version ${String(format)} or lane ${String(lane)}.`
    )
  const value: unknown = JSON.parse(
    utf8.decode(buffer.subarray(marker.length + 2))
  )
  return lane === plain ? value : restore(value)
}

export const encodeSavedValue = (value: unknown): Uint8Array => {
  let lane = plain
  const ancestors: { holder: object; original: object }[] = []
  const encodeTag = (kind: string, data: unknown) => {
    lane = tagged
    return { [tagKey]: [kind, data] }
  }
  const json = JSON.stringify(
    value,
    function (this: Record<string, unknown>, key: string): unknown {
      while (ancestors.length > 0 && ancestors.at(-1)?.holder !== this)
        ancestors.pop()
      const input = this[key]
      if (input === null) return null
      if (input === undefined) {
        if (Array.isArray(this) && !Object.hasOwn(this, key))
          throw new TypeError(
            'A sparse array cannot be saved in a session value.'
          )
        return encodeTag('undefined', null)
      }
      if (typeof input === 'number') {
        if (Object.is(input, -0)) return encodeTag('number', '-0')
        return Number.isFinite(input)
          ? input
          : encodeTag('number', String(input))
      }
      if (typeof input === 'bigint') return encodeTag('bigint', String(input))
      if (typeof input === 'string' || typeof input === 'boolean') return input
      if (typeof input !== 'object')
        throw new TypeError(
          `A ${typeof input} cannot be saved in a session value.`
        )
      if (ancestors.some(ancestor => ancestor.original === input))
        throw new TypeError(
          'A circular reference cannot be saved in a session value.'
        )
      let encoded: object = input
      if (Buffer.isBuffer(input))
        encoded = encodeTag('buffer', input.toString('base64'))
      else if (input instanceof Uint8Array)
        encoded = encodeTag(
          'bytes',
          Buffer.from(
            input.buffer,
            input.byteOffset,
            input.byteLength
          ).toString('base64')
        )
      else if (input instanceof Map)
        encoded = encodeTag('map', [...input.entries()])
      else if (input instanceof Set)
        encoded = encodeTag('set', [...input.values()])
      else if (input instanceof Date)
        encoded = encodeTag(
          'date',
          Number.isNaN(input.getTime()) ? null : input.getTime()
        )
      else if (input instanceof Error)
        encoded = encodeTag('error', [
          input.name,
          input.message,
          input.stack ?? null,
          ...(Object.hasOwn(input, 'cause') ? [input.cause] : [])
        ])
      else if (!Array.isArray(input)) {
        const prototype = Object.getPrototypeOf(input)
        if (prototype !== Object.prototype && prototype !== null)
          throw new TypeError(
            'An unsupported object cannot be saved in a session value.'
          )
        if (Object.hasOwn(input, tagKey))
          encoded = encodeTag('object', Object.entries(input))
      }
      ancestors.push({ holder: encoded, original: input })
      return encoded
    }
  )
  return Buffer.concat([
    marker,
    Buffer.from([version, lane]),
    Buffer.from(json, 'utf8')
  ])
}
