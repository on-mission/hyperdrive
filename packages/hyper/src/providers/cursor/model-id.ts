import type { Failure } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { ModelMapping, Settings } from '../catalogue.js'
import { cursorProviderId } from './provider-id.js'

export const unsupportedCursorSetting = (
  settings: Record<string, unknown>
): Failure | undefined => {
  for (const [key, value] of Object.entries(
    (settings['settings'] ?? {}) as Record<string, unknown>
  )) {
    if (
      (key === 'effort' &&
        (typeof value === 'string' || typeof value === 'boolean')) ||
      (key === 'permission' && (value === 'full' || value === 'accept-edits'))
    )
      continue
    return {
      code: 'cursor-settings-invalid',
      kind: 'invalid-request',
      provider: cursorProviderId,
      message: `Cursor has no place for ${key} "${String(value)}".`
    }
  }
  return undefined
}

type Parameter = {
  id: string
  displayName?: string
  values: { value: string; displayName?: string }[]
}
export type SdkModel = {
  id: string
  displayName: string
  description?: string
  parameters?: Parameter[]
  variants?: {
    params: { id: string; value: string }[]
    displayName: string
    isDefault?: boolean
    isMaxMode?: boolean
  }[]
}

const title = (part: string): string => part[0]!.toUpperCase() + part.slice(1)

// Cursor names reasoning differently per model; each is the same option.
const effortParameterIds = ['reasoning_effort', 'effort', 'reasoning']

const makers: Record<string, string> = {
  grok: 'Grok',
  claude: 'Claude',
  gpt: 'GPT',
  gemini: 'Gemini',
  composer: 'Cursor',
  default: 'Cursor',
  glm: 'GLM',
  deepseek: 'DeepSeek'
}

/** The model's reasoning parameter, whatever Cursor calls it. */
export const effortParameter = (model: SdkModel): Parameter | undefined =>
  model.parameters?.find(item => effortParameterIds.includes(item.id))

type Variant = NonNullable<SdkModel['variants']>[number]

const valueIn = (variant: Variant, id: string): string | undefined =>
  variant.params.find(item => item.id === id)?.value

// '256k' and '1m' as token counts, to prefer the smaller context.
const contextSize = (value: string | undefined): number => {
  const match = /^(\d+(?:\.\d+)?)([km])$/u.exec(value ?? '')
  if (match === null) return Number.POSITIVE_INFINITY
  return Number(match[1]) * (match[2] === 'm' ? 1_000_000 : 1_000)
}

/**
 * The variant Hyper starts from: Cursor's default when it is a standard
 * one, else a standard (not max mode) variant that keeps the default's
 * other values where it can, with fast off and the smaller context.
 * Max mode bills more on every turn, so it is never the starting point.
 */
const standardVariant = (model: SdkModel): Variant | undefined => {
  const variants = model.variants ?? []
  const preferred = variants.find(item => item.isDefault) ?? variants[0]
  if (preferred === undefined || preferred.isMaxMode !== true) return preferred
  const standard = variants.filter(item => item.isMaxMode !== true)
  if (standard.length === 0) return preferred
  const kept = (variant: Variant) =>
    preferred.params.filter(
      item =>
        item.id !== 'context' &&
        item.id !== 'fast' &&
        valueIn(variant, item.id) === item.value
    ).length
  const rank = (variant: Variant): [number, number, number] => [
    -kept(variant),
    valueIn(variant, 'fast') === 'true' ? 1 : 0,
    contextSize(valueIn(variant, 'context'))
  ]
  return [...standard].sort((a, b) => {
    const [x, y] = [rank(a), rank(b)]
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
  })[0]
}

/** The effort Hyper's starting variant uses. */
export const defaultEffort = (model: SdkModel): string | undefined => {
  const parameter = effortParameter(model)
  if (parameter === undefined) return undefined
  return standardVariant(model)?.params.find(item => item.id === parameter.id)
    ?.value
}

export const CursorModelId: ModelMapping = {
  parse(vendorId) {
    const prefix = vendorId.split('-')[0]!
    const maker = makers[prefix] ?? title(prefix)
    const familyFirst =
      /^(?:claude)-(?<family>[a-z]+)-(?<version>\d+(?:-\d+)*)$/u.exec(vendorId)
    const versionFirst =
      /^(?:grok|gpt|gemini|composer)-(?<version>\d+(?:\.\d+)*)(?:-(?<family>[a-z]+))?$/u.exec(
        vendorId
      )
    const match = familyFirst ?? versionFirst
    return {
      model: vendorId,
      maker,
      family: match?.groups?.['family'] ? title(match.groups['family']) : null,
      version: match?.groups?.['version']?.replaceAll('-', '.') ?? null,
      variant: null
    }
  },
  vendorId({ model }) {
    return model
  }
}

type SdkSelection = {
  id: string
  params?: { id: string; value: string | boolean }[]
  maxMode?: boolean
}

const fromVariant = (id: string, variant: Variant): SdkSelection => ({
  id,
  params: variant.params,
  ...(variant.isMaxMode ? { maxMode: true } : {})
})

/**
 * The only provider module that translates a Hyper selection to SDK params.
 * Every parameter but effort keeps the starting variant's value (context,
 * fast, thinking); effort replaces only its own. A pick never lands on max
 * mode when a standard variant has that effort.
 */
export const toSdkSelection = (
  model: SdkModel,
  settings: Settings
): SdkSelection => {
  const failure = unsupportedCursorSetting({ settings })
  if (failure !== undefined)
    throw new HyperFailure('invalid-request', failure.message, {
      provider: cursorProviderId
    })
  const base = standardVariant(model)
  const effort = settings['effort']
  if (effort === undefined)
    return base === undefined ? { id: model.id } : fromVariant(model.id, base)
  const parameterId = effortParameter(model)?.id ?? 'reasoning_effort'
  const wanted = [
    ...(base?.params ?? []).filter(item => item.id !== parameterId),
    { id: parameterId, value: effort }
  ]
  const same = (params: { id: string; value: string }[]) =>
    params.length === wanted.length &&
    wanted.every(item =>
      params.some(param => param.id === item.id && param.value === item.value)
    )
  const withEffort = (item: Variant) => valueIn(item, parameterId) === effort
  const variant =
    model.variants?.find(item => same(item.params)) ??
    model.variants?.find(item => withEffort(item) && item.isMaxMode !== true) ??
    model.variants?.find(withEffort)
  if (variant !== undefined) return fromVariant(model.id, variant)
  return {
    id: model.id,
    params: wanted,
    ...(base?.isMaxMode ? { maxMode: true } : {})
  }
}
