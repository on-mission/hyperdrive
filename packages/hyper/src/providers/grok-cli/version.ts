const minimum = { major: 1, minor: 0, patch: 104 }
const below = { major: 3, minor: 0, patch: 0 }
// The version Hyper's install steps pin; it must stay inside the range above.
export const pinnedGrokVersion = '1.0.116'

const tokenPattern = /grok\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/

export const supportedGrokRange = `>= ${minimum.major}.${minimum.minor}.${minimum.patch} <${below.major}.${below.minor}.${below.patch}`

export const readVersionToken = (output: string): string | null => {
  const match = tokenPattern.exec(output)
  return match?.[1] ?? null
}
