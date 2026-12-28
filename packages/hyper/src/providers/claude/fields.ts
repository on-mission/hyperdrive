import type { JsonValue } from '../../events/json.js'

export const listed = <T>(items: readonly T[]): T[] | undefined =>
  items.length === 0 ? undefined : [...items]

export const recordOf = (
  value: JsonValue | undefined
): { [key: string]: JsonValue } | undefined => {
  if (
    value === undefined ||
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    return undefined
  }
  return value
}

export const stringField = (
  value: JsonValue | undefined,
  key: string
): string | undefined => {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const field = record[key]
  return typeof field === 'string' ? field : undefined
}
