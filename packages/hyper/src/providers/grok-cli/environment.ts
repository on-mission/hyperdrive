import { processEnvironment } from '../../platform/index.js'

// These select API-key or pay-as-you-go auth. GROK_AUTH is the subscription
// session JSON (the file is the fallback). GROK_AUTH_PROVIDER_* is a
// documented sign-in command. GROK_DEPLOYMENT_KEY is an enterprise management
// key, not the API-key switch. GROK_DISABLE_API_KEY_AUTH forces the
// deployment IdP, not grok.com, so it is not set.
export const grokXaiKeyEnvironment = [
  'XAI_API_KEY',
  'GROK_CODE_XAI_API_KEY'
] as const

const apiKeyEnvironment = [
  ...grokXaiKeyEnvironment,
  'CURSOR_API_KEY',
  'CURSOR_AUTH_TOKEN',
  'ELECTRON_RUN_AS_NODE'
] as const

export const grokProcessEnvironment = (
  extra: Readonly<Record<string, string>>
): Record<string, string> => {
  const env = processEnvironment()
  for (const key of apiKeyEnvironment) delete env[key]
  return {
    ...env,
    GROK_DISABLE_AUTOUPDATER: '1',
    ...extra
  }
}
