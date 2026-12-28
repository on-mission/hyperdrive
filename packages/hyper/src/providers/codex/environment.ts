import { homedir } from 'node:os'
import { join } from 'node:path'
import { omit } from 'radash'
import { processEnvironment } from '../../platform/index.js'

const homeVariable = 'CODEX_HOME'

/** The home the caller or the user named: explicit, then the variable. */
const namedHome = (
  env: Readonly<Record<string, string>>,
  home: string | undefined
): string | undefined => {
  if (home !== undefined) return home
  const configured = env[homeVariable]?.trim()
  return configured === undefined || configured === '' ? undefined : configured
}

/**
 * The folder Codex keeps its files in: the caller's home, else
 * `CODEX_HOME` from the environment Codex runs with, else `~/.codex`.
 */
export const codexHome = (input: { home?: string }): string =>
  namedHome(processEnvironment(), input.home) ?? join(homedir(), '.codex')

/**
 * Names that carry an API key or access token. Codex would bill or sign in
 * with them instead of the ChatGPT subscription.
 */
export const codexCredentialEnvironmentNames = [
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CODEX_ACCESS_TOKEN'
] as const

/**
 * Names that would bill an API key, or send Codex to an endpoint other than
 * the signed-in ChatGPT subscription. Every Codex process Hyper starts gets
 * `processEnvironment()` with these names removed.
 *
 * OPENAI_API_KEY — rust-v0.174.0 `codex-rs/login/src/auth/manager.rs`
 * `OPENAI_API_KEY_ENV_VAR`; `cli/src/login.rs` (`codex login --with-api-key`).
 * T3 `CodexManagedRuntime.ts:126` deletes it.
 * CODEX_API_KEY — the same `manager.rs` `CODEX_API_KEY_ENV_VAR`.
 * `exec-server/README.md` sends it as a bearer token.
 * CODEX_ACCESS_TOKEN — the same `manager.rs` `CODEX_ACCESS_TOKEN_ENV_VAR`.
 * `cli/src/login.rs` (`codex login --with-access-token`).
 * OPENAI_BASE_URL — T3 `CodexManagedRuntime.ts:127` deletes it. Codex's config
 * docs override the built-in openai `base_url` with it. 0.174 reads the
 * override as the config field `openai_base_url` (`config/src/config_toml.rs`),
 * passed into `built_in_model_providers` (`core/src/config/mod.rs`).
 * CODEX_OSS_BASE_URL, CODEX_OSS_PORT — rust-v0.174.0
 * `model-provider-info/src/lib.rs` `create_oss_provider`.
 * CODEX_REFRESH_TOKEN_URL_OVERRIDE, CODEX_REVOKE_TOKEN_URL_OVERRIDE —
 * `manager.rs` `REFRESH_TOKEN_URL_OVERRIDE_ENV_VAR` and
 * `REVOKE_TOKEN_URL_OVERRIDE_ENV_VAR`.
 */
export const codexBillingEnvironmentNames = [
  ...codexCredentialEnvironmentNames,
  'OPENAI_BASE_URL',
  'CODEX_OSS_BASE_URL',
  'CODEX_OSS_PORT',
  'CODEX_REFRESH_TOKEN_URL_OVERRIDE',
  'CODEX_REVOKE_TOKEN_URL_OVERRIDE',
  'ELECTRON_RUN_AS_NODE'
] as const

/**
 * The environment for every Codex process Hyper starts: the caller's
 * environment without the billing names, plus the sign-in home
 * (`CODEX_HOME`) and the client name Codex reports as its originator
 * (`CODEX_INTERNAL_ORIGINATOR_OVERRIDE`).
 */
export const codexProcessEnvironment = (input: {
  home?: string
  clientName?: string
}): Record<string, string> => {
  const env = processEnvironment()
  const home = namedHome(env, input.home)
  return {
    ...omit(env, [...codexBillingEnvironmentNames]),
    ...(input.clientName === undefined
      ? {}
      : { CODEX_INTERNAL_ORIGINATOR_OVERRIDE: input.clientName }),
    ...(home === undefined ? {} : { [homeVariable]: home })
  }
}
