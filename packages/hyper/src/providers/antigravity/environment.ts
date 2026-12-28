import { processEnvironment } from '../../platform/index.js'

// These families can select another account, project, endpoint, or CLI mode.
export const removedPrefixes = [
  'GEMINI_',
  'GOOGLE_',
  'CLOUDSDK_',
  'GCLOUD_',
  'AGY_',
  'ANTIGRAVITY_'
] as const

export const removedNames = new Set([
  'ELECTRON_RUN_AS_NODE',
  // An inherited Crashpad pipe can have a dead owner.
  'CHROME_CRASHPAD_PIPE_NAME'
])

/**
 * The environment for every agy process Hyper starts. Preserve toolchain
 * settings, but remove names that can change its vendor profile. agy's
 * self-updater is always off so it cannot replace a live binary.
 *
 * Hyper uses the user's own vendor profile for every provider: one
 * account per provider on a machine (see providerSetupSchema). Antigravity
 * is the case that raised it: Hyper reuses the account signed in to the
 * Antigravity app. On agy 1.5 a separate profile folder does not separate
 * the sign-in, and Hyper will not fake a remote session to force one.
 */
export const antigravityProcessEnvironment = (): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(processEnvironment())) {
    const upper = name.toUpperCase()
    if (
      removedNames.has(upper) ||
      removedPrefixes.some(prefix => upper.startsWith(prefix))
    )
      continue
    env[name] = value
  }
  return { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
}
