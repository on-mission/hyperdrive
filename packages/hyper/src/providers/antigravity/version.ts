const minimum = { major: 1, minor: 5, patch: 22 }

const tokenPattern = /\b(\d+)\.(\d+)\.(\d+)\b/

export const supportedAntigravityRange = `>=${minimum.major}.${minimum.minor}.${minimum.patch}`

export const readVersionToken = (stdout: string): string | null =>
  tokenPattern.exec(stdout)?.[0] ?? null
