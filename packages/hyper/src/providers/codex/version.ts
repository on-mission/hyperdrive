const minimum = { major: 0, minor: 174, patch: 0 }

export const supportedCodexRange = `>= ${minimum.major}.${minimum.minor}.${minimum.patch}`

export const readVersionToken = (stdout: string): string | null => {
  const match = /codex-cli\s+(\S+)/.exec(stdout)
  return match?.[1] ?? null
}
