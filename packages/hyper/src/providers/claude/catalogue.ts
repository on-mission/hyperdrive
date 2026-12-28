import type {
  EffortLevel,
  FastModeDisabledReason,
  PermissionMode
} from '@anthropic-ai/claude-agent-sdk'
import { group, listify, pick, sift, unique } from 'radash'
import { z } from 'zod'
import {
  type BooleanOption,
  type Catalogue,
  type CatalogueModel,
  type Choice,
  catalogueSchema,
  type PermissionLevelId,
  permissionLevelIds,
  permissionLevels,
  permissionOptionId,
  type ResolvedSelection,
  type SelectOption
} from '../catalogue.js'
import { ContextWindow } from '../context-window.js'
import type { AccountEvidence } from '../index.js'
import type { Method } from './account.js'
import { accountStatus, initAccountSchema } from './account.js'
import { claudeContextWindows } from './context-windows.js'
import { ClaudeFailure } from './failure.js'
import { ClaudeModelId } from './model-id.js'

// Checked against the SDK's union both ways: this list breaks the build on
// a level the SDK removes, and `effortLabels` on one it adds.
const effortLevels = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const satisfies readonly EffortLevel[]

const effortLevelSchema = z.enum(effortLevels)

const rowSchema = z.object({
  value: z.string().min(1),
  resolvedModel: z.string().min(1).optional(),
  displayName: z.string().min(1),
  description: z.string().optional(),
  supportsEffort: z.boolean().optional(),
  supportedEffortLevels: z.array(z.string().min(1)).optional(),
  supportsFastMode: z.boolean().optional(),
  supportsAutoMode: z.boolean().optional(),
  overflow: z.boolean().optional()
})

type Row = z.infer<typeof rowSchema>

const listedSchema = z.object({
  models: z.array(rowSchema).nullish()
})

const fastModeSchema = z.object({
  fast_mode_state: z.string().optional(),
  fast_mode_disabled_reason: z.string().optional()
})

type FastMode = z.infer<typeof fastModeSchema>

// The option ids Claude lists, and the only setting keys it is sent.
const settingKeys = [
  'effort',
  'speed',
  permissionOptionId,
  'interaction'
] as const

type SettingKey = (typeof settingKeys)[number]

const permissionChoiceSchema = z.enum(permissionLevelIds)
type InteractionChoiceId = 'default' | 'plan'

const interactionChoice = (
  choice: Choice & { id: InteractionChoiceId }
): Choice => choice

const settingApply = (unset: 'omit' | 'send-default') => ({
  when: 'anytime' as const,
  unset,
  scope: 'session' as const
})

const protocol = (message: string, raw?: unknown): never => {
  throw ClaudeFailure.thrown('provider-unavailable', message, raw)
}

const invalid = (message: string): never => {
  throw ClaudeFailure.thrown('invalid-request', message)
}

const effortLabels: Record<EffortLevel | 'default', string> = {
  default: 'Default',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max'
}

// A level this SDK does not know is shown as the vendor wrote it.
const effortLabel = (id: string): string => {
  if (id === 'default') return effortLabels.default
  const parsed = effortLevelSchema.safeParse(id)
  return parsed.success ? effortLabels[parsed.data] : id
}

// A level Claude lists that the SDK's `effort` start option cannot carry.
const unsendableEffort = (level: string): string =>
  `Claude listed effort "${level}", and this SDK cannot send it.`

/** The aliases Hyper recommends, best first. */
const recommendedAliases = ['opus', 'fable'] as const

// The recommended aliases lead, in their own order.
const rankedAliases: readonly string[] = [
  ...recommendedAliases,
  'sonnet',
  'haiku'
]

const aliasRank = (value: string): number | null => {
  const index = rankedAliases.indexOf(value)
  return index === -1 ? null : index
}

const rank = (row: Row, id: string): number => {
  const alias = aliasRank(row.value)
  if (alias !== null) return alias
  if (row.value === id) return rankedAliases.length
  return rankedAliases.length + 1
}

const effortOption = (row: Row): SelectOption | null => {
  if (row.supportsEffort !== true) return null
  const levels = unique(
    (row.supportedEffortLevels ?? []).filter(level => level !== 'default')
  )
  if (levels.length === 0) return null
  return {
    id: 'effort' satisfies SettingKey,
    label: 'Effort',
    role: 'effort',
    kind: 'select',
    default: 'default',
    apply: settingApply('omit'),
    // A level the SDK cannot send is listed, and cannot be chosen.
    choices: [
      { id: 'default', label: effortLabel('default') },
      ...levels.map(
        (id): Choice =>
          effortLevelSchema.safeParse(id).success
            ? { id, label: effortLabel(id) }
            : {
                id,
                label: effortLabel(id),
                unavailable: { reason: unsendableEffort(id) }
              }
      )
    ]
  }
}

// Reasons that leave fast mode selectable: the SDK opt-in this provider
// sends, and the ones Claude reports before it knows.
const passingFastModeReasons = [
  'sdk_opt_in_required',
  'pending',
  'network_error',
  'unknown'
] as const

type PassingFastModeReason = (typeof passingFastModeReasons)[number]

type BlockingFastModeReason = Exclude<
  FastModeDisabledReason,
  PassingFastModeReason
>

// Keyed by the SDK's union, so a reason the SDK adds fails the build here.
const fastModeBlocked: Record<BlockingFastModeReason, string> = {
  free: 'Fast mode is not included in this plan.',
  preference: "Fast mode is turned off in Claude's settings.",
  extra_usage_disabled: 'Fast mode needs extra usage turned on.',
  not_first_party:
    'Fast mode needs a Claude account, not a third-party provider.',
  disabled_by_env: 'Fast mode is turned off by an environment setting.',
  model_not_allowed: 'Fast mode is not allowed for this model.'
}

const unknownFastModeReason = 'Claude says fast mode is not available.'

const passesFastMode = (reason: string): boolean =>
  passingFastModeReasons.some(passing => passing === reason)

const blocksFastMode = (reason: string): reason is BlockingFastModeReason =>
  Object.hasOwn(fastModeBlocked, reason)

const speedOption = (pace: FastMode): BooleanOption => {
  const reason = pace.fast_mode_disabled_reason
  const base: BooleanOption = {
    id: 'speed' satisfies SettingKey,
    label: 'Fast mode',
    // On means eligible. Claude may still serve a request at standard speed.
    description:
      'Makes this model eligible for faster responses. Claude may still answer a request at standard speed.',
    role: 'speed',
    kind: 'boolean',
    default: pace.fast_mode_state === 'on',
    apply: settingApply('omit')
  }
  if (reason === undefined || reason.length === 0 || passesFastMode(reason)) {
    return base
  }
  return {
    ...base,
    unavailable: {
      reason: blocksFastMode(reason)
        ? fastModeBlocked[reason]
        : unknownFastModeReason
    }
  }
}

type StartMode = Extract<
  PermissionMode,
  'default' | 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions'
>

// Bypass is sent with its flag and no other mode is.
type StartPermission =
  | {
      permissionMode: 'bypassPermissions'
      allowDangerouslySkipPermissions: true
    }
  | { permissionMode: Exclude<StartMode, 'bypassPermissions'> }

const permissionRows: Record<
  PermissionLevelId,
  { mode: StartMode; description?: string }
> = {
  supervised: { mode: 'default' },
  'accept-edits': {
    mode: 'acceptEdits',
    description:
      'Auto-approve edits, ask before other actions. File commands in the folder also run without asking.'
  },
  auto: { mode: 'auto' },
  full: { mode: 'bypassPermissions' }
}

const permissionOption = (): SelectOption => ({
  id: permissionOptionId,
  label: 'Permissions',
  role: 'permission',
  kind: 'select',
  default: 'full',
  apply: settingApply('send-default'),
  choices: permissionLevels.map(level => ({
    id: level.id,
    label: level.label,
    description: permissionRows[level.id].description ?? level.description
  }))
})

const interactionOption = (): SelectOption => ({
  id: 'interaction' satisfies SettingKey,
  label: 'Mode',
  role: 'interaction',
  kind: 'select',
  default: 'default' satisfies InteractionChoiceId,
  apply: settingApply('omit'),
  choices: [
    interactionChoice({ id: 'default', label: 'Default' }),
    interactionChoice({
      id: 'plan',
      label: 'Plan',
      suspends: 'permission'
    })
  ]
})

const modelFrom = (
  id: string,
  rows: readonly [Row, ...Row[]],
  pace: FastMode
): CatalogueModel => {
  const [first, ...rest] = rows
  const winner = rest.reduce(
    (left, right) => (rank(left, id) <= rank(right, id) ? left : right),
    first
  )
  const description =
    winner.description !== undefined && winner.description.length > 0
      ? winner.description
      : undefined
  const recommended = rows.some(
    row =>
      recommendedAliases.some(alias => alias === row.value) &&
      row.overflow !== true
  )
  return {
    id,
    ...pick(ClaudeModelId.parse(id), ['maker', 'family', 'version']),
    contextWindow: ContextWindow.fromTable(claudeContextWindows, id),
    displayName: winner.displayName,
    ...(description === undefined ? {} : { description }),
    recommended,
    options: sift([
      effortOption(winner),
      winner.supportsFastMode === true ? speedOption(pace) : null,
      permissionOption(),
      interactionOption()
    ])
  }
}

type DefaultName =
  | { kind: 'absent' }
  | { kind: 'unnamed' }
  | { kind: 'named'; id: string }

const defaultName = (row: Row | null): DefaultName => {
  if (row === null) return { kind: 'absent' }
  if (row.resolvedModel === undefined) return { kind: 'unnamed' }
  return { kind: 'named', id: row.resolvedModel }
}

/** A catalogue, and the signed-in account its probe reported. */
export type ProbedCatalogue = {
  status: Extract<AccountEvidence<Method>, { kind: 'installed' }>['signIn'] & {
    kind: 'signed-in'
  }
  catalogue: Catalogue
}

type ClaudeCatalogueResult = { kind: 'ready' } & ProbedCatalogue

/**
 * The initialize reply, and nothing else. The `default` row is not a
 * model: its `resolvedModel` names the account default when that id is
 * listed. A miss leaves `defaultModelId` unset and marks no model
 * `vendorDefault`.
 */
const fromInit = (init: unknown, fetchedAt: number): ClaudeCatalogueResult => {
  const account = initAccountSchema.safeParse(init)
  if (!account.success) {
    throw protocol('Claude did not report a signed-in account.', init)
  }
  const status = accountStatus(account.data.account)
  const listed = listedSchema.safeParse(init)
  if (!listed.success || listed.data.models == null) {
    throw protocol('Claude did not report its models.', init)
  }
  const pace = fastModeSchema.safeParse(init)
  if (!pace.success) {
    throw protocol('Claude did not report fast mode.', init)
  }
  const rows = listed.data.models
  const namedDefault = defaultName(
    rows.find(row => row.value === 'default') ?? null
  )
  const grouped = group(
    rows.filter(row => row.value !== 'default'),
    row => row.resolvedModel ?? row.value
  )
  const models = sift(
    listify(grouped, (id, groupedRows) => {
      const [first, ...rest] = groupedRows ?? []
      return first === undefined
        ? null
        : modelFrom(id, [first, ...rest], pace.data)
    })
  )
  const listedIds = new Set(models.map(model => model.id))
  const named =
    namedDefault.kind === 'named' && listedIds.has(namedDefault.id)
      ? namedDefault.id
      : null
  const fallback =
    namedDefault.kind === 'absent'
      ? models.find(model => model.recommended)?.id
      : undefined
  const defaultModelId = named ?? fallback
  const stamped = models.map(model =>
    named !== null && model.id === named
      ? { ...model, vendorDefault: true }
      : model
  )
  const parsed = catalogueSchema.safeParse({
    provider: 'claude',
    plan: status.account.plan,
    fetchedAt,
    ...(defaultModelId === undefined ? {} : { defaultModelId }),
    models: stamped
  })
  if (!parsed.success) {
    throw protocol("Claude's catalogue could not be built.", init)
  }
  return {
    kind: 'ready',
    status,
    catalogue: parsed.data
  }
}

export type ClaudeStartFields = {
  model: string
  effort?: string | boolean
  settings?: { fastMode: string | boolean }
  permissionMode: string | boolean
  allowDangerouslySkipPermissions?: true
}

const knownSetting = (key: string): key is SettingKey =>
  settingKeys.some(setting => setting === key)

const modeOf = (level: PermissionLevelId): StartPermission => {
  const row = permissionRows[level]
  return row.mode === 'bypassPermissions'
    ? { permissionMode: row.mode, allowDangerouslySkipPermissions: true }
    : { permissionMode: row.mode }
}

/** The SDK start fields, including the interaction mode that suspends permission. */
const startFields = (selection: ResolvedSelection): ClaudeStartFields => {
  const settings = selection.settings
  for (const key of Object.keys(settings)) {
    if (knownSetting(key)) continue
    throw invalid(`Option "${key}" is not a Claude setting.`)
  }
  const { effort, speed, interaction } = settings
  const level = settings[permissionOptionId] ?? 'full'
  const permission = permissionChoiceSchema.safeParse(level)
  return {
    model: ClaudeModelId.vendorId(selection),
    ...(interaction !== undefined && interaction !== 'default'
      ? { permissionMode: interaction }
      : permission.success
        ? modeOf(permission.data)
        : { permissionMode: level }),
    ...(effort === undefined || effort === 'default' ? {} : { effort }),
    ...(speed === undefined ? {} : { settings: { fastMode: speed } })
  }
}

/** Claude's side of the catalogue: build it, and encode a selection. */
export const ClaudeCatalogue = { fromInit, startFields }
