import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SdkModel } from './model-id.js'

/**
 * Undocumented Cursor SDK env (checked in @cursor/sdk before HTTP model list).
 * When set to a JSON array of model rows (or `{ items: [...] }`), the SDK skips
 * GET /v1/models for local validation on Agent.create, resume, and send.
 * If Cursor removes or renames it, agent workers fall back to live listing
 * (subject to Cursor's get_models rate limit).
 */
export const CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON =
  'CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON' as const

/** Short keeper-launch pointer; worker expands this into the SDK env at startup. */
export const HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE =
  'HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE' as const

const catalogFileName = 'hyper-local-model-catalog.json'

export const localModelCatalogFilePath = (sdkDirectory: string): string =>
  join(sdkDirectory, catalogFileName)

export const writeLocalModelCatalogFile = (
  sdkDirectory: string,
  models: readonly SdkModel[]
): string | undefined => {
  if (models.length === 0) return undefined
  const path = localModelCatalogFilePath(sdkDirectory)
  const temporary = join(sdkDirectory, `${catalogFileName}.${randomUUID()}.tmp`)
  const body = JSON.stringify(models.map(row => ({ ...row })))
  writeFileSync(temporary, body, 'utf8')
  renameSync(temporary, path)
  return path
}

/** Env for keeper spawn (file path only — full JSON exceeds the 64KiB header cap). */
export const localModelCatalogLaunchEnv = (
  sdkDirectory: string,
  models: readonly SdkModel[]
): Record<string, string> | undefined => {
  const path = writeLocalModelCatalogFile(sdkDirectory, models)
  return path === undefined
    ? undefined
    : { [HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE]: path }
}

export const hydrateSdkLocalModelCatalogFromLaunchEnv = (): void => {
  const path = process.env[HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE]
  delete process.env[HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE]
  if (path === undefined || path.length === 0) return
  try {
    const json = readFileSync(path, 'utf8')
    JSON.parse(json)
    process.env[CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON] = json
  } catch {
    delete process.env[CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON]
  }
}

export const localModelRows = (): readonly SdkModel[] => {
  const raw = process.env[CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON]
  if (raw === undefined || raw.length === 0) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed !== null && typeof parsed === 'object' && 'items' in parsed
        ? parsed.items
        : undefined
    return Array.isArray(rows)
      ? rows.filter(
          row =>
            row !== null &&
            typeof row === 'object' &&
            typeof row.id === 'string'
        )
      : []
  } catch {
    return []
  }
}

/** Drop in-process SDK catalog env only; never unlink the shared on-disk file. */
export const clearLocalModelCatalogEnv = (): void => {
  delete process.env[CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON]
  delete process.env[HYPER_CURSOR_LOCAL_MODEL_CATALOG_FILE]
}

export const ensureLocalCatalogCoversModel = (modelId: string): void => {
  const rows = localModelRows()
  if (rows.length > 0 && !rows.some(row => row.id === modelId))
    clearLocalModelCatalogEnv()
}
