import {
  type Catalogue,
  type CatalogueModel,
  catalogueSchema,
  type PermissionLevelId,
  type SelectOption,
  permissionOption as sharedPermissionOption
} from '../catalogue.js'
import {
  CursorModelId,
  defaultEffort,
  effortParameter,
  type SdkModel
} from './model-id.js'

const apply = { when: 'start', unset: 'omit', scope: 'session' } as const

const cursorPermissionLevels = [
  'full',
  'accept-edits'
] as const satisfies readonly PermissionLevelId[]

const cursorPermissionOption = (toolApproval: boolean): SelectOption => {
  const option = sharedPermissionOption({
    apply,
    unavailableReason: 'Cursor does not support that permission level in Hyper.'
  })
  const acceptEditsUnavailable = toolApproval
    ? undefined
    : {
        unavailable: {
          reason: 'Requires Cursor SDK 1.6.1 (install update from Hyper setup).'
        }
      }
  return {
    ...option,
    choices: option.choices
      .filter(choice =>
        cursorPermissionLevels.some(level => level === choice.id)
      )
      .map(choice => {
        const { id, label, description } = choice
        return {
          id,
          label,
          description:
            id === 'accept-edits'
              ? 'Allow routine workspace edits. Ask when Cursor requires approval for other operations.'
              : description,
          ...(id === 'accept-edits' ? acceptEditsUnavailable : {})
        }
      })
  }
}

const effortLabels: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  'extra-high': 'Extra high',
  max: 'Max'
}

const effortOption = (model: SdkModel): SelectOption | null => {
  const parameter = effortParameter(model)
  if (parameter === undefined || parameter.values.length === 0) return null
  const choices = parameter.values.map(item => ({
    id: item.value,
    label: item.displayName ?? effortLabels[item.value] ?? item.value
  }))
  const fallback = defaultEffort(model)
  return {
    id: 'effort',
    role: 'effort',
    kind: 'select',
    label: 'Reasoning',
    apply,
    choices,
    ...(fallback !== undefined && choices.some(item => item.id === fallback)
      ? { default: fallback }
      : {})
  }
}

export const cursorCatalogue = (
  models: SdkModel[],
  input?: { toolApproval?: boolean }
): Catalogue =>
  catalogueSchema.parse({
    provider: 'cursor',
    plan: null,
    fetchedAt: Date.now(),
    models: models.map((model): CatalogueModel => {
      const name = CursorModelId.parse(model.id)
      const effort = effortOption(model)
      return {
        id: name.model,
        maker: name.maker,
        family: name.family,
        version: name.version,
        displayName: model.displayName,
        ...(model.description ? { description: model.description } : {}),
        recommended: false,
        contextWindow: null,
        options: [
          ...(effort === null ? [] : [effort]),
          cursorPermissionOption(input?.toolApproval === true)
        ]
      }
    })
  })
