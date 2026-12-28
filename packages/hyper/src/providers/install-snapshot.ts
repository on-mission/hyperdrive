/** Output retained for install snapshots and subscribers. */
export const rememberInstallLine = (
  lines: readonly string[],
  line: string
): string[] => {
  if (line.length === 0) return [...lines]
  return [...lines, line]
}

export const appendInstallOutput = (
  lines: readonly string[],
  text: string
): string[] =>
  rememberInstallLine(lines, text.endsWith('\n') ? text.slice(0, -1) : text)
