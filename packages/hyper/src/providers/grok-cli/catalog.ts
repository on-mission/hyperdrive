import { boil, group, sift } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import { HyperFailure, unreachable } from '../../failure.js'
import {
  type Apply,
  type Catalogue,
  type CatalogueModel,
  type Choice,
  catalogueSchema,
  compareVersions,
  composedName,
  type ModelName,
  permissionOptionId,
  type SelectOption,
  permissionOption as sharedPermissionOption
} from '../catalogue.js'
import { ContextWindow } from '../context-window.js'
import { grokContextWindows } from './context-windows.js'
import { GrokModelId, type GrokVariant } from './model-id.js'
import { grokProviderId } from './provider-id.js'

/**
 * Ids the catalogue writes. The encoder and the session runtime read
 * these same constants off `GrokCatalog`.
 */
const optionId = {
  effort: 'effort',
  speed: GrokModelId.speed.option,
  permission: permissionOptionId,
  interaction: 'interaction'
} as const

/** Choice ids the catalogue writes for permission and interaction. */
const choiceId = {
  full: 'full',
  default: 'default',
  plan: 'plan'
} as const

const planUnavailable = "Not yet: Hyper doesn't show you a plan to approve."

const sessionSetting = {
  when: 'start',
  unset: 'send-default',
  scope: 'session'
} satisfies Apply

const variantApply = {
  when: 'start',
  unset: 'send-default',
  scope: 'session'
} satisfies Apply

const serverSetting = {
  when: 'start',
  unset: 'send-default',
  scope: 'server'
} satisfies Apply

const effortSchema = z.object({
  id: z.string().min(1).nullish(),
  value: z.string().min(1).nullish(),
  // Not an id. A bad string must not fail a row the model list accepts.
  label: z.string().min(1).nullish().catch(null),
  description: z.string().min(1).nullish().catch(null),
  default: z.boolean().nullish()
})

const listedModelSchema = z.object({
  modelId: z.string().min(1).nullish(),
  id: z.string().min(1).nullish(),
  name: z.string().min(1).nullish(),
  description: z.string().min(1).nullish().catch(null),
  _meta: z
    .object({
      reasoningEffort: z.string().min(1).nullish(),
      reasoningEfforts: z.array(effortSchema).nullish(),
      // Not a nonnegative integer means no window. One bad value must
      // not fail the model list.
      totalContextTokens: z.number().int().nonnegative().nullish().catch(null)
    })
    .nullish()
})

const modelListSchema = z
  .object({
    currentModelId: z.string().min(1).nullish(),
    availableModels: z.array(listedModelSchema).nullish()
  })
  .refine(
    value =>
      (value.currentModelId !== undefined && value.currentModelId !== null) ||
      (value.availableModels !== undefined && value.availableModels !== null)
  )

// Each element is parsed with `listedModelSchema`. One bad row is
// skipped, so it does not drop the models beside it.
const modelEnvelopeSchema = z.object({
  _meta: z.object({
    modelState: z.object({
      currentModelId: z.string().min(1).nullish(),
      availableModels: z.array(z.unknown())
    })
  })
})

type ListedModel = z.infer<typeof listedModelSchema>
type Effort = z.infer<typeof effortSchema>

type Draft = {
  id: string
  displayName: string
  description: string | null
  contextTokens: number | null
  effort: SelectOption | null
}

type EffortRead =
  | { kind: 'open'; effort: null }
  | { kind: 'option'; effort: SelectOption }
  | { kind: 'bad'; reason: string }

type Taken = {
  row: ListedModel
  draft: Draft
}

const permissionOption: SelectOption = sharedPermissionOption({
  apply: serverSetting,
  unavailableReason:
    "Grok doesn't send approval requests to other apps in this version."
})

const interactionChoices: Choice[] = [
  { id: choiceId.default, label: 'Default' },
  {
    id: choiceId.plan,
    label: 'Plan',
    suspends: optionId.permission,
    unavailable: { reason: planUnavailable }
  }
]

const interactionOption: SelectOption = {
  id: optionId.interaction,
  label: 'Mode',
  description: 'Hyper asks Grok not to plan, and declines any plan approval.',
  role: 'interaction',
  kind: 'select',
  default: choiceId.default,
  apply: serverSetting,
  choices: interactionChoices
}

const text = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null || value.length === 0) return null
  return value
}

const effortId = (effort: Effort): string | null =>
  text(effort.value) ?? text(effort.id)

const limitOf = (model: ListedModel): number | null => {
  const limit = model._meta?.totalContextTokens
  if (limit === undefined || limit === null) return null
  return limit
}

const slugOf = (model: ListedModel): string | null =>
  text(model.modelId) ?? text(model.id)

const defaultEffortId = (model: ListedModel): string | null => {
  const efforts = model._meta?.reasoningEfforts ?? []
  const marked = efforts.filter(effort => effort.default === true)
  const markedEffort = marked.length === 1 ? marked[0] : undefined
  const markedName = markedEffort === undefined ? null : effortId(markedEffort)
  if (marked.length === 1 && markedName !== null) return markedName
  return text(model._meta?.reasoningEffort)
}

const newer = (left: string, right: string): boolean => {
  const a = GrokModelId.parse(left).version
  const b = GrokModelId.parse(right).version
  if (a === null) return false
  if (b === null) return true
  return compareVersions(a, b) > 0
}

type GrokModelList = {
  currentModelId: string | null
  models: readonly {
    id: string
    limit: number | null
    listed: ListedModel
  }[]
}

type ModelList = z.infer<typeof modelListSchema>

const listedFrom = (models: readonly ListedModel[]): GrokModelList['models'] =>
  models.flatMap(model => {
    const slug = slugOf(model)
    if (slug === null) return []
    return [
      {
        id: slug,
        limit: limitOf(model),
        listed: model
      }
    ]
  })

const listFrom = (list: ModelList): GrokModelList => ({
  currentModelId: text(list.currentModelId),
  models: listedFrom(list.availableModels ?? [])
})

/**
 * Context windows from a model list. Tries `_x.ai/models/update` (the list
 * itself), `session/new` (`models`), then `initialize` (`_meta.modelState`).
 * The id is `slugOf`. `totalContextTokens`
 * only. `contextWindows` is not the window we report.
 */
const readModelList = (value: unknown): GrokModelList | null => {
  const top = modelListSchema.safeParse(value)
  if (top.success) return listFrom(top.data)
  const nested = z.object({ models: modelListSchema }).safeParse(value)
  if (nested.success) return listFrom(nested.data.models)
  const initialize = z
    .object({ _meta: z.object({ modelState: modelListSchema }) })
    .safeParse(value)
  if (initialize.success) return listFrom(initialize.data._meta.modelState)
  return null
}

const choicesOf = (efforts: readonly Effort[]): Choice[] => {
  const choices: Choice[] = []
  for (const effort of efforts) {
    const id = effortId(effort)
    const label = text(effort.label)
    if (id === null || label === null) continue
    if (choices.some(choice => choice.id === id)) continue
    const description = text(effort.description)
    choices.push(
      description === null ? { id, label } : { id, label, description }
    )
  }
  return choices
}

const readEffort = (row: ListedModel): EffortRead => {
  const efforts = row._meta?.reasoningEfforts ?? []
  if (efforts.length === 0) return { kind: 'open', effort: null }
  const choices = choicesOf(efforts)
  if (choices.length === 0) {
    return { kind: 'bad', reason: 'its effort list could not be read' }
  }
  const defaultEffort = defaultEffortId(row)
  if (
    defaultEffort === null ||
    !choices.some(choice => choice.id === defaultEffort)
  ) {
    return { kind: 'bad', reason: 'it has no reasoning effort' }
  }
  return {
    kind: 'option',
    effort: {
      id: optionId.effort,
      label: 'Effort',
      role: 'effort',
      kind: 'select',
      default: defaultEffort,
      apply: sessionSetting,
      choices
    }
  }
}

// The catalogue omits a zero window. Its schema only accepts a positive
// count. The context-window read still reports zero.
const catalogueContextTokens = (model: ListedModel): number | null => {
  const tokens = model._meta?.totalContextTokens
  if (tokens === undefined || tokens === null || tokens === 0) return null
  return tokens
}

const collectRows = (
  values: readonly unknown[],
  onSkip: (detail: string) => void
): Taken[] => {
  const seen = new Set<string>()
  const taken: Taken[] = []
  for (const value of values) {
    const parsed = listedModelSchema.safeParse(value)
    if (!parsed.success) {
      onSkip(
        `the row could not be read at ${parsed.error.issues[0]?.path.join('.') || '(root)'}`
      )
      continue
    }
    const row = parsed.data
    const id = text(row.modelId) ?? text(row.id)
    const displayName = text(row.name)
    if (id === null || displayName === null) {
      onSkip(id ?? 'missing id or name')
      continue
    }
    const effort = readEffort(row)
    switch (effort.kind) {
      case 'bad':
        onSkip(`${id}: ${effort.reason}`)
        continue
      case 'open':
      case 'option':
        break
      default:
        return unreachable(effort)
    }
    if (seen.has(id)) {
      onSkip(`${id}: repeated id`)
      continue
    }
    seen.add(id)
    taken.push({
      row,
      draft: {
        id,
        displayName,
        description: text(row.description),
        contextTokens: catalogueContextTokens(row),
        effort: effort.effort
      }
    })
  }
  return taken
}

const windowOf = (draft: Draft) =>
  draft.contextTokens === null
    ? ContextWindow.fromTable(grokContextWindows, draft.id)
    : { tokens: draft.contextTokens, source: 'vendor' as const }

// Speed can switch a start to any row in the group, and each row checks
// effort against its own list, so the option offers only the ids every
// row lists, in the default row's order and words.
const sharedEffort = (
  id: string,
  rows: readonly Draft[],
  shown: Draft,
  onSkip: (detail: string) => void
): SelectOption | null => {
  const base = shown.effort
  if (base === null) return null
  const choices = base.choices.filter(choice =>
    rows.every(row =>
      row.effort?.choices.some(listed => listed.id === choice.id)
    )
  )
  const rowIds = rows.map(row => row.id).join(', ')
  const first = choices[0]
  if (first === undefined) {
    onSkip(`a model's effort: ${id} rows ${rowIds} share no effort ids`)
    return null
  }
  const kept = choices.some(choice => choice.id === base.default)
  if (!kept)
    onSkip(
      `a model's effort default: ${base.default} not listed by every ${id} row (${rowIds})`
    )
  return { ...base, default: kept ? base.default : first.id, choices }
}

const toCatalogueModel = (
  id: string,
  rows: readonly Draft[],
  recommended: ReadonlySet<string>,
  currentModelId: string | null,
  onSkip: (detail: string) => void
): CatalogueModel => {
  const { fast, standard: standardChoice } = GrokModelId.speed
  const named = rows.map(row => ({ row, name: GrokModelId.parse(row.id) }))
  const choiceOf = (name: ModelName<GrokVariant>): GrokVariant['choice'] =>
    name.variant?.choice ?? standardChoice
  const standardNamed = named.find(
    item => choiceOf(item.name) === standardChoice
  )
  const standard = standardNamed?.row
  const currentNamed = named.find(item => item.row.id === currentModelId)
  const [first] = named
  const defaultNamed = currentNamed ?? standardNamed ?? first
  if (defaultNamed === undefined)
    throw new HyperFailure('other', `Grok model "${id}" has no rows.`)
  const { row: shown, name } = defaultNamed
  // A fast row needs the option, alone too, so the filled default sends
  // its exact vendor id even when no standard row is listed.
  const speed: SelectOption[] = !named.some(
    item => choiceOf(item.name) === fast
  )
    ? []
    : [
        {
          id: optionId.speed,
          label: 'Speed',
          role: 'speed',
          kind: 'select',
          default: choiceOf(defaultNamed.name),
          apply: variantApply,
          choices: named.map(item => ({
            id: choiceOf(item.name),
            label: choiceOf(item.name) === fast ? 'Fast' : 'Standard',
            vendorId: item.row.id,
            contextWindow: windowOf(item.row)
          }))
        }
      ]
  return {
    id,
    maker: name.maker,
    family: name.family,
    version: name.version,
    displayName:
      standard?.displayName ?? composedName(name) ?? shown.displayName,
    ...(shown.description === null ? {} : { description: shown.description }),
    recommended: recommended.has(id),
    ...(rows.some(row => row.id === currentModelId)
      ? { vendorDefault: true as const }
      : {}),
    contextWindow: windowOf(shown),
    options: sift([
      sharedEffort(id, rows, shown, onSkip),
      ...speed,
      permissionOption,
      interactionOption
    ])
  }
}

const catalogueRows = (
  initialize: JsonValue
): z.infer<typeof modelEnvelopeSchema> => {
  const parsed = modelEnvelopeSchema.safeParse(initialize)
  if (!parsed.success) {
    throw new HyperFailure(
      'provider-unavailable',
      'Grok did not report its models.',
      { provider: 'grok-cli', cause: parsed.error }
    )
  }
  return parsed.data
}

/**
 * One initialize result, plus the plan from the same probe's billing
 * call, becomes the catalogue. A row that cannot be read is skipped,
 * and `onSkip` hears that row. The id is `modelId`, or `id` when
 * `modelId` is absent. The model mapping groups standard and fast
 * vendor rows under one catalogue model and names its parts.
 */
const catalogue = (input: {
  initialize: JsonValue
  plan: string | null
  fetchedAt: number
  onSkip: (detail: string) => void
  onWindowMismatch?: (id: string, vendor: number, hyper: number) => void
}): Catalogue => {
  const state = catalogueRows(input.initialize)._meta.modelState
  const currentModelId = text(state.currentModelId)
  const drafts = collectRows(state.availableModels, input.onSkip).map(
    item => item.draft
  )
  drafts.forEach(draft => {
    if (draft.contextTokens === null) return
    const reference = ContextWindow.row(grokContextWindows, draft.id)
    if (reference === null || reference.tokens === draft.contextTokens) return
    input.onWindowMismatch?.(draft.id, draft.contextTokens, reference.tokens)
  })
  // Keys are vendor model ids, never integer-like, so key order is the
  // order each model was first listed.
  const grouped = group(drafts, draft => GrokModelId.parse(draft.id).model)
  const versioned = Object.keys(grouped).filter(
    id => GrokModelId.parse(id).version !== null
  )
  const newest = boil(versioned, (best, id) => (newer(id, best) ? id : best))
  const recommended = new Set(
    newest === null
      ? []
      : versioned.filter(
          id =>
            GrokModelId.parse(id).version === GrokModelId.parse(newest).version
        )
  )
  const models = Object.entries(grouped).flatMap(([id, rows]) =>
    rows === undefined
      ? []
      : [toCatalogueModel(id, rows, recommended, currentModelId, input.onSkip)]
  )
  const defaultModelId =
    currentModelId === null
      ? undefined
      : GrokModelId.parse(currentModelId).model
  const parsed = catalogueSchema.safeParse({
    provider: grokProviderId,
    plan: input.plan,
    fetchedAt: input.fetchedAt,
    ...(defaultModelId === undefined ||
    !drafts.some(draft => draft.id === currentModelId)
      ? {}
      : { defaultModelId }),
    models
  })
  if (!parsed.success) {
    throw new HyperFailure(
      'provider-unavailable',
      'Grok did not report its models.',
      { provider: 'grok-cli', cause: parsed.error }
    )
  }
  return parsed.data
}

/** Grok's model catalogue: the ids it writes and the reads that produce them. */
/**
 * Grok refuses `--permission-mode acceptEdits` over stdio (only on its
 * daemon) and has no other edits-only mode, so that level is not offered.
 */
const stdioRefused: Record<string, string> = {
  'accept-edits': 'Grok runs this level only on its daemon, not over stdio.'
}

/**
 * The permission levels Grok takes over stdio, all with its approval
 * callbacks.
 */
const stdioPermissions = (catalogue: Catalogue): Catalogue => ({
  ...catalogue,
  models: catalogue.models.map(model => ({
    ...model,
    options: model.options.map(option => {
      if (option.kind !== 'select' || option.role !== 'permission')
        return option
      return {
        ...option,
        choices: option.choices.map(choice => {
          const refused = stdioRefused[choice.id]
          if (refused !== undefined)
            return { ...choice, unavailable: { reason: refused } }
          if (choice.unavailable === undefined) return choice
          const { unavailable: _unavailable, ...rest } = choice
          return rest
        })
      }
    })
  }))
})

export const GrokCatalog = {
  optionId,
  choiceId,
  readModelList,
  catalogue,
  stdioPermissions
}
