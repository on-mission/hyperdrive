import { group, select, sort } from 'radash'
import { HyperFailure } from '../../failure.js'
import {
  type Catalogue,
  type CatalogueModel,
  type Choice,
  catalogueSchema,
  composedName,
  type PermissionLevelId,
  permissionLevels,
  permissionOptionId,
  type SelectOption,
  permissionOption as sharedPermissionOption
} from '../catalogue.js'
import { ContextWindow } from '../context-window.js'
import { antigravityContextWindows } from './context-windows.js'
import { type AntigravityLevel, AntigravityModelId } from './model-id.js'
import { antigravityProviderId } from './provider-id.js'
import { readCatalogueRow, type SessionNew } from './session-new.js'

/**
 * Ids the catalogue writes. The encoder reads these same constants off
 * `AntigravityCatalog`.
 */
const optionId = {
  effort: AntigravityModelId.effort.option,
  permission: permissionOptionId,
  interaction: 'interaction'
} as const

/** Choice ids the catalogue writes for permission and interaction. */
const choiceId = {
  default: 'default',
  plan: 'plan'
} as const

const unavailablePlan = "Not yet: Hyper doesn't show you a plan to approve."

/** Session mode ids Antigravity reports in `session/new`. */
const vendorMode = {
  default: 'default',
  acceptEdits: 'accept-edits',
  plan: 'plan'
} as const

type VendorModeId = (typeof vendorMode)[keyof typeof vendorMode]

/** The choice ids the interaction option writes. */
type InteractionChoiceId = (typeof choiceId)['default' | 'plan']

/** A choice, and the vendor mode that must be listed for it to be offered. */
type ModeChoice<Id extends string> = {
  mode: VendorModeId | null
  choice: Choice & { id: Id }
}

const lists = (modeIds: ReadonlySet<string>, mode: VendorModeId): boolean =>
  modeIds.has(mode)

/**
 * How one permission level is launched: whether `agy acp` gets the
 * skip-permissions flag, the session mode the level needs, and whether the
 * session must report it opened in that mode. A null mode sends no
 * `session/set_mode` and checks no reported mode.
 */
type PermissionLaunch = {
  skipPermissions: boolean
  mode: (typeof vendorMode)['default' | 'acceptEdits'] | null
  /**
   * Whether a start is refused unless the session reports it opened in
   * `mode`. Supervised asks before edits and commands only in the mode a
   * session opens in.
   */
  mustOpenInMode: boolean
}

/** A session mode a permission level is launched in. */
export type AntigravityLaunchMode = NonNullable<PermissionLaunch['mode']>

/**
 * The one mapping from a permission level to what Antigravity is launched
 * with. Every level has a row; null is a level that cannot be applied at
 * all.
 */
const permissionLaunch: {
  readonly [Level in PermissionLevelId]: PermissionLaunch | null
} = {
  supervised: {
    skipPermissions: false,
    mode: vendorMode.default,
    mustOpenInMode: true
  },
  'accept-edits': {
    skipPermissions: false,
    mode: vendorMode.acceptEdits,
    mustOpenInMode: false
  },
  auto: null,
  full: { skipPermissions: true, mode: null, mustOpenInMode: false }
}

/** The level a session with no stored permission setting runs at. */
const unsetPermissionLevel: PermissionLevelId = 'full'

/**
 * Reads a stored permission setting once. Unset is Full access; a value
 * that names no level is null, which the caller refuses.
 */
const permissionLevelOf = (
  stored: string | boolean | undefined
): PermissionLevelId | null =>
  stored === undefined
    ? unsetPermissionLevel
    : (permissionLevels.find(level => level.id === stored)?.id ?? null)

/** A level's launch row, or null for a level Antigravity cannot apply. */
const launchOf = (level: PermissionLevelId): PermissionLaunch | null =>
  permissionLaunch[level]

/**
 * Whether a session that lists `modeIds` can run at a level: the level has
 * a launch row, and the mode that row needs is one the session lists.
 */
const levelAvailable = (
  level: PermissionLevelId,
  modeIds: ReadonlySet<string>
): boolean => {
  const launch = launchOf(level)
  return (
    launch !== null && (launch.mode === null || lists(modeIds, launch.mode))
  )
}

const permission = {
  level: permissionLevelOf,
  launch: launchOf,
  available: levelAvailable
}

/** Why a level with no launch row is unavailable: no session offers it. */
const levelNotOffered = "Antigravity doesn't offer it."

/** Why a level is unavailable when this session does not list its mode. */
const levelNotListed = "This Antigravity session doesn't offer it."

/**
 * What Full access does on Antigravity, in place of the shared sentence:
 * it can still ask before a command.
 */
const fullAccessDescription =
  'Antigravity runs edits without asking. It can still ask before a command.'

const permissionSelect = (modeIds: ReadonlySet<string>): SelectOption => {
  const option = sharedPermissionOption({
    apply: {
      when: 'start',
      unset: 'send-default',
      scope: 'session'
    },
    unavailableReason: levelNotOffered,
    descriptions: { full: fullAccessDescription }
  })
  return {
    ...option,
    choices: option.choices.map(choice => {
      const level = permissionLevels.find(item => item.id === choice.id)
      // A choice the shared option left available, or one that is no
      // level, is kept as it is.
      if (choice.unavailable === undefined || level === undefined) return choice
      if (launchOf(level.id) === null) return choice
      return levelAvailable(level.id, modeIds)
        ? { ...choice, unavailable: undefined }
        : { ...choice, unavailable: { reason: levelNotListed } }
    })
  }
}

/** Default sends nothing to the vendor: the session stays in the mode it opens in. */
const interactionChoices: readonly ModeChoice<InteractionChoiceId>[] = [
  {
    mode: null,
    choice: { id: choiceId.default, label: 'Default' }
  },
  {
    mode: vendorMode.plan,
    choice: {
      id: choiceId.plan,
      label: 'Plan',
      unavailable: { reason: unavailablePlan }
    }
  }
]

const interaction = (modeIds: ReadonlySet<string>): SelectOption => ({
  id: optionId.interaction,
  label: 'Mode',
  role: 'interaction',
  kind: 'select',
  default: choiceId.default,
  apply: {
    when: 'start',
    unset: 'omit',
    scope: 'session'
  },
  choices: select(
    interactionChoices,
    item => item.choice,
    item => item.mode === null || lists(modeIds, item.mode)
  )
})

/** The account's models with their options, from a `session/new` result. */
const catalogueFrom = (
  session: SessionNew,
  plan: string | null,
  fetchedAt: number,
  onSkip: (detail: string) => void
): Catalogue => {
  const available = session.models?.availableModels
  if (available === undefined)
    throw new HyperFailure(
      'provider-unavailable',
      'Antigravity did not report its models.',
      { provider: antigravityProviderId }
    )
  const currentId = session.models?.currentModelId
  // One malformed mode nulls the whole block, which reads exactly like a
  // vendor that listed no modes.
  if (session.modes === null || session.modes === undefined)
    onSkip('session modes: missing or malformed')
  const modeIds = new Set(
    session.modes?.availableModes.map(mode => mode.id) ?? []
  )
  type Listed = { id: string; name: string | null; description: string | null }
  const listedRows: Listed[] = []
  const seenModelIds = new Set<string>()
  for (const listed of available) {
    const row = readCatalogueRow(listed)
    const id = row.modelId
    if (id === null || id === undefined) {
      onSkip(
        typeof listed.modelId === 'string'
          ? 'a model row: model id out of bounds'
          : 'a model row: missing model id'
      )
      continue
    }
    if (seenModelIds.has(id)) {
      onSkip('a model row: duplicate model id')
      continue
    }
    seenModelIds.add(id)
    if (typeof listed.name === 'string' && row.name == null)
      onSkip('a model name: out of bounds')
    if (typeof listed.description === 'string' && row.description == null)
      onSkip('a model description: out of bounds')
    listedRows.push({
      id,
      name: row.name ?? null,
      description: row.description ?? null
    })
  }
  // Keys are vendor model ids, never integer-like, so key order is the
  // order each model was first listed.
  const groups = group(
    listedRows,
    row => AntigravityModelId.parse(row.id).model
  )
  const levels = AntigravityModelId.effort.levels
  const effortLabel: Record<AntigravityLevel, string> = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra high'
  }
  const preferredEffort: AntigravityLevel = 'medium'
  // Vendor ids a start can reach. A bare id listed beside effort variants
  // cannot be picked, so it is skipped and never names the default.
  const startable = new Set<string>()
  const models: CatalogueModel[] = Object.entries(groups).flatMap(
    ([id, rows = []]) => {
      const [first] = rows
      if (first === undefined) return []
      const name = AntigravityModelId.parse(first.id)
      const variants = sort(
        rows.flatMap(row => {
          const variant = AntigravityModelId.parse(row.id).variant
          return variant === null ? [] : [{ ...row, effort: variant.choice }]
        }),
        row => levels.indexOf(row.effort)
      )
      const offered = variants.length === 0 ? rows : variants
      for (const row of rows) {
        if (offered.some(item => item.id === row.id)) startable.add(row.id)
        else onSkip(`a model row: ${row.id} lists effort variants beside it`)
      }
      const lowest = variants[0]
      const selected =
        lowest === undefined
          ? null
          : (variants.find(row => row.id === currentId) ??
            variants.find(row => row.effort === preferredEffort) ??
            lowest)
      const shown = selected ?? first
      const effort: SelectOption[] =
        selected === null
          ? []
          : [
              {
                id: optionId.effort,
                label: 'Reasoning',
                role: 'effort',
                kind: 'select',
                default: selected.effort,
                apply: {
                  when: 'start',
                  unset: 'send-default',
                  scope: 'session'
                },
                choices: variants.map(row => ({
                  id: row.effort,
                  label: effortLabel[row.effort],
                  vendorId: row.id,
                  contextWindow: ContextWindow.fromTable(
                    antigravityContextWindows,
                    row.id
                  )
                }))
              }
            ]
      return [
        {
          id,
          maker: name.maker,
          family: name.family,
          version: name.version,
          contextWindow: ContextWindow.fromTable(
            antigravityContextWindows,
            shown.id
          ),
          displayName: composedName(name) ?? shown.name ?? id,
          ...(shown.description ? { description: shown.description } : {}),
          recommended: false,
          ...(offered.some(row => row.id === currentId)
            ? { vendorDefault: true as const }
            : {}),
          options: [...effort, permissionSelect(modeIds), interaction(modeIds)]
        }
      ]
    }
  )
  const defaultModelId =
    currentId == null ? undefined : AntigravityModelId.parse(currentId).model
  if (currentId && !seenModelIds.has(currentId))
    onSkip('the default model: not among the listed models')
  else if (currentId && !startable.has(currentId))
    onSkip(`the default model: ${currentId} lists effort variants beside it`)
  const parsed = catalogueSchema.safeParse({
    provider: antigravityProviderId,
    plan,
    fetchedAt,
    ...(currentId && startable.has(currentId) && defaultModelId
      ? { defaultModelId }
      : {}),
    models
  })
  if (!parsed.success)
    throw new HyperFailure(
      'provider-unavailable',
      'Antigravity model data is malformed.',
      {
        provider: antigravityProviderId,
        cause: parsed.error
      }
    )
  return parsed.data
}

/** Antigravity's model catalogue: the ids it writes and the reads that produce them. */
export const AntigravityCatalog: {
  optionId: typeof optionId
  permission: typeof permission
  catalogue: typeof catalogueFrom
} = {
  optionId,
  permission,
  catalogue: catalogueFrom
}
