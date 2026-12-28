import { homedir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from '../../events/json.js'
import { HyperFailure } from '../../failure.js'
import { readJson, writeAtomic } from '../../platform/file-io.js'
import {
  type AntigravityCodeSignIn,
  startAntigravityCodeSignIn
} from './code-sign-in.js'

// Gemini Enterprise: the project and region go into the user's own agy
// profile, then top-level `agy login --no-browser` signs in under them
// (plan Gemini Enterprise, no plan menu). agy reads them only at sign-in;
// they stay afterwards. `agy acp --login` ignores them.

type JsonObject = { [key: string]: JsonValue }

const isObject = (value: JsonValue): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Sets `fields` in the JSON object at `file`, keeping every other key. A file that is not a JSON object is refused, never overwritten. */
export const mergeJsonFile = async (
  file: string,
  fields: JsonObject
): Promise<void> => {
  const found = await readJson(file)
  if (
    found.status === 'corrupt' ||
    (found.status === 'found' && !isObject(found.json))
  )
    throw new HyperFailure(
      'provider-unavailable',
      `${file} is not a JSON object, so Hyper did not change it. Fix or remove it, then sign in again.`,
      { cause: found.status === 'corrupt' ? found.cause : found.json }
    )
  const current =
    found.status === 'found' && isObject(found.json) ? found.json : {}
  await writeAtomic(
    file,
    `${JSON.stringify({ ...current, ...fields }, null, 2)}\n`
  )
}

/** Writes the Gemini Enterprise project and region where `agy login` reads them. */
export const writeEnterpriseSettings = async (input: {
  home: string
  project: string
  location: string
}): Promise<void> => {
  const folder = join(input.home, '.gemini', 'antigravity-cli')
  await mergeJsonFile(join(folder, 'settings.json'), {
    gcp: { project: input.project, location: input.location }
  })
  await mergeJsonFile(join(folder, 'cache', 'onboarding.json'), {
    previousAuthMethod: 'gcp'
  })
}

export const startAntigravityEnterpriseSignIn = async (input: {
  executable: string
  project: string
  location: string
  signal: AbortSignal
  signedIn: (signal: AbortSignal) => Promise<boolean>
  home?: string
}): Promise<AntigravityCodeSignIn> => {
  input.signal.throwIfAborted()
  await writeEnterpriseSettings({
    home: input.home ?? homedir(),
    project: input.project,
    location: input.location
  })
  return startAntigravityCodeSignIn({
    executable: input.executable,
    args: ['login', '--no-browser'],
    signal: input.signal,
    signedIn: input.signedIn
  })
}
