import type { Settings } from '../catalogue.js'
import { type SdkModel, toSdkSelection } from './model-id.js'

export { unsupportedCursorSetting } from './model-id.js'

export type CursorPermissionLevel = 'full' | 'accept-edits'

export type CursorSdkModelSelection = {
  id: string
  params?: { id: string; value: string | boolean }[]
  maxMode?: boolean
}

export const cursorSdkModelSelection = (model: {
  id: string
  params?: { id: string; value: string | boolean }[] | undefined
  maxMode?: boolean | undefined
}): CursorSdkModelSelection => ({
  id: model.id,
  ...(model.params === undefined ? {} : { params: model.params }),
  ...(model.maxMode === undefined ? {} : { maxMode: model.maxMode })
})

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

export const selectionSettingsFrom = (
  settings: Record<string, unknown>
): Settings => {
  const nested = object(settings['settings'])
  const picked: Settings = {}
  if (
    typeof nested['effort'] === 'string' ||
    typeof nested['effort'] === 'boolean'
  )
    picked['effort'] = nested['effort']
  if (typeof nested['permission'] === 'string')
    picked['permission'] = nested['permission']
  return picked
}

export const cursorPermissionLevel = (
  settings: Record<string, unknown>
): CursorPermissionLevel =>
  selectionSettingsFrom(settings)['permission'] === 'accept-edits'
    ? 'accept-edits'
    : 'full'

/** Resolved selection when this provider already has SDK model rows; omit when unknown. */
export const tryResolveCursorModelSelection = (
  modelId: string,
  settings: Record<string, unknown>,
  models: readonly SdkModel[]
): CursorSdkModelSelection | undefined => {
  if (models.length === 0) return undefined
  const row = models.find(item => item.id === modelId)
  if (row === undefined) return undefined
  return toSdkSelection(row, selectionSettingsFrom(settings))
}
