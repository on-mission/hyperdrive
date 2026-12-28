const hourMs = 60 * 60 * 1000
const dayMs = 24 * hourMs

export const windows = {
  '24h': 24 * hourMs,
  '7d': 7 * dayMs,
  '30d': 30 * dayMs
} as const

export type UsageWindow = keyof typeof windows

export const defaultUsageWindow = '7d' satisfies UsageWindow

const defaultDayCount = windows[defaultUsageWindow] / dayMs

/** The usage help sentence's name for the default window. */
export const defaultUsageWindowPhrase = `${defaultDayCount} ${
  defaultDayCount === 1 ? 'day' : 'days'
}`
