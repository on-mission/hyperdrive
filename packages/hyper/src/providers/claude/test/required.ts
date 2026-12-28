export function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null)
    throw new Error('Required live-test value is missing.')
  return value
}
