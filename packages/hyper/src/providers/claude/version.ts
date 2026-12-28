/**
 * runtime.ts's command_lifecycle handling was checked under
 * @anthropic-ai/claude-agent-sdk 0.3.337 and Claude Code 2.1.337 (this floor).
 * The frame is outside the SDK's message types, so it is re-checked when
 * either moves. The literal type below makes a new floor fail to compile
 * until this note is updated; the SDK side is guarded in runtime.ts by
 * `commandLifecycleType`, which stops compiling once the SDK types the frame.
 */
type CheckedClaudeCode = { major: 2; minor: 1; patch: 337 }

const minimum: CheckedClaudeCode = { major: 2, minor: 1, patch: 337 }

type Semver = {
  major: number
  minor: number
  patch: number
  prerelease: boolean
}

const semverPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/
const tokenPattern = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/

export const supportedClaudeRange = `>= ${minimum.major}.${minimum.minor}.${minimum.patch}`

export const readVersionToken = (stdout: string): string | null => {
  const match = tokenPattern.exec(stdout)
  return match?.[1] ?? null
}

const parseSemver = (token: string): Semver | null => {
  const match = semverPattern.exec(token)
  if (match === null) return null
  const major = match[1]
  const minor = match[2]
  const patch = match[3]
  if (major === undefined || minor === undefined || patch === undefined) {
    return null
  }
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: match[4] !== undefined
  }
}

const compare = (left: Semver, right: Semver): number => {
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (left.prerelease === right.prerelease) return 0
  return left.prerelease ? -1 : 1
}

export const versionSupported = (token: string): boolean => {
  const parsed = parseSemver(token)
  if (parsed === null) return false
  return compare(parsed, { ...minimum, prerelease: false }) >= 0
}
