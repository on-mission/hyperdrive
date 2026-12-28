import { pick } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import { HyperFailure } from '../../failure.js'
import {
  type Catalogue,
  type CatalogueModel,
  catalogueSchema,
  compareVersions,
  type PermissionLevelId,
  permissionLevelIds,
  permissionOptionId,
  type SelectOption,
  type Settings,
  permissionOption as sharedPermissionOption,
  unattendedLevel
} from '../catalogue.js'
import { ContextWindow } from '../context-window.js'
import { type AccountRead, accountStatus } from './account.js'
import { codexContextWindows } from './context-windows.js'
import { CodexModelId } from './model-id.js'
import type {
  CodexParams,
  ModelListResult,
  ThreadStartParams
} from './protocol.js'
import { codexProviderId } from './provider-id.js'

// The settings Codex takes, in catalogue order. `codexApplied` refuses
// any other key, and the option builders use these ids.
const codexOptionIds = [
  'effort',
  'speed',
  permissionOptionId,
  'interaction'
] as const
const [effortId, speedId, permissionId, interactionId] = codexOptionIds

// The one interaction Codex runs with.
const defaultInteractionChoiceId = 'default'

const sentSetting = {
  when: 'anytime',
  unset: 'send-default',
  scope: 'session'
} as const

const omittedSetting = {
  when: 'anytime',
  unset: 'omit',
  scope: 'session'
} as const

/**
 * How Codex runs one permission level: the thread's approval policy and
 * sandbox, and the sandbox policy every turn carries.
 */
type CodexPermission = {
  approvalPolicy: string | boolean
  sandbox?: ThreadStartParams['sandbox']
  sandboxPolicy?: CodexParams['turn/start']['sandboxPolicy']
}

/** The unchanged full-access wire values. */
export const codexFullAccess = {
  approvalPolicy: 'never',
  sandbox: 'danger-full-access',
  sandboxPolicy: { type: 'dangerFullAccess' }
} satisfies CodexPermission

/** The permission levels Codex can encode. */
type CodexLevel = Exclude<PermissionLevelId, 'auto'>

// Known levels map to Codex's approval and sandbox fields.
const codexPermissions = {
  supervised: {
    approvalPolicy: 'untrusted',
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly' }
  },
  'accept-edits': {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite' }
  },
  full: codexFullAccess
} satisfies Record<CodexLevel, CodexPermission>

const isCodexLevel = (value: string): value is CodexLevel =>
  Object.hasOwn(codexPermissions, value)

// The levels Codex can encode, in catalogue order.
const codexLevels: readonly PermissionLevelId[] = permissionLevelIds.filter(
  id => Object.hasOwn(codexPermissions, id)
)

/** Known levels map to both fields; other values go to Codex as approval policy. */
const codexPermission = (level: string | boolean): CodexPermission =>
  typeof level === 'string' && isCodexLevel(level)
    ? codexPermissions[level]
    : { approvalPolicy: level }

const effortLabels: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra'
}

/** The families whose newest visible model is recommended. */
const families = ['sol', 'astra'] as const

type Family = (typeof families)[number]

const isFamily = (value: string): value is Family =>
  families.some(family => family === value)

const effortChoiceSchema = z.object({
  reasoningEffort: z.string().min(1),
  description: z.string().nullish()
})

const tierSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullish(),
  description: z.string().nullish()
})

const upgradeInfoSchema = z.object({
  model: z.string().nullish(),
  upgradeCopy: z.string().nullish(),
  migrationMarkdown: z.string().nullish(),
  retirementAt: z.number().int().nonnegative().nullish()
})

const rowSchema = z.object({
  id: z.string().nullish(),
  model: z.string().nullish(),
  displayName: z.string().nullish(),
  description: z.string().nullish(),
  hidden: z.boolean().nullish(),
  isDefault: z.boolean().nullish(),
  defaultReasoningEffort: z.string().nullish(),
  supportedReasoningEfforts: z.array(effortChoiceSchema).nullish(),
  serviceTiers: z.array(tierSchema).nullish(),
  defaultServiceTier: z.string().nullish(),
  upgrade: z.string().nullish(),
  upgradeInfo: upgradeInfoSchema.nullish()
})

type Row = z.infer<typeof rowSchema>

const text = (value: string | null | undefined): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const protocolInvalid = (cause?: z.ZodError): HyperFailure =>
  new HyperFailure('provider-unavailable', 'Codex did not report its models.', {
    provider: codexProviderId,
    ...(cause === undefined ? {} : { cause })
  })

const refused = (message: string): HyperFailure =>
  new HyperFailure('invalid-request', message, {
    provider: codexProviderId
  })

/** Pages model/list to the end; a repeated cursor fails the list. */
export const listModelRows = async (
  request: (params: CodexParams['model/list']) => Promise<ModelListResult>,
  options: {
    includeHidden: boolean
  }
): Promise<readonly JsonValue[]> => {
  const hidden = options.includeHidden ? { includeHidden: true } : {}
  const rows: JsonValue[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  for (;;) {
    const listed: ModelListResult = await request(
      cursor === null ? hidden : { cursor, ...hidden }
    )
    for (const row of listed.data) rows.push(row)
    const next = listed.nextCursor
    if (next === undefined || next === null || next.length === 0) return rows
    if (seen.has(next)) throw protocolInvalid()
    seen.add(next)
    cursor = next
  }
}

const effortLabel = (id: string): string => effortLabels[id] ?? id

// Newest visible sol and newest visible astra. Hidden rows stay in the
// catalogue; this flag no longer drops them.
const recommendedIds = (
  models: readonly { id: string; hidden: boolean }[]
): ReadonlySet<string> => {
  const best = new Map<Family, { id: string; version: string }>()
  for (const model of models) {
    if (model.hidden) continue
    const { family: word, version } = CodexModelId.parse(model.id)
    if (word === null || version === null) continue
    const family = word.toLowerCase()
    if (!isFamily(family)) continue
    const current = best.get(family)
    if (current !== undefined && compareVersions(version, current.version) <= 0)
      continue
    best.set(family, { id: model.id, version })
  }
  return new Set([...best.values()].map(item => item.id))
}

const described = (
  description: string | null | undefined
): { description: string } | Record<string, never> => {
  const value = text(description)
  return value === null ? {} : { description: value }
}

// A row whose default effort is missing or not one of its efforts keeps
// the model and its efforts but has no default: the option is then
// `omit`, so an unset effort sends none. One odd row never sinks the list.
const effortOption = (row: Row): SelectOption | null => {
  const efforts = row.supportedReasoningEfforts ?? []
  if (efforts.length === 0) return null
  const choices = efforts.map(effort => ({
    id: effort.reasoningEffort,
    label: effortLabel(effort.reasoningEffort),
    ...described(effort.description)
  }))
  const fallback = text(row.defaultReasoningEffort)
  if (fallback === null || !choices.some(choice => choice.id === fallback)) {
    return {
      id: effortId,
      label: 'Effort',
      role: 'effort',
      kind: 'select',
      apply: omittedSetting,
      choices
    }
  }
  return {
    id: effortId,
    label: 'Effort',
    role: 'effort',
    kind: 'select',
    default: fallback,
    apply: sentSetting,
    choices
  }
}

const speedOption = (row: Row): SelectOption | null => {
  const tiers = row.serviceTiers ?? []
  if (tiers.length === 0) return null
  const choices = tiers.map(tier => ({
    id: tier.id,
    label: text(tier.name) ?? tier.id,
    ...described(tier.description)
  }))
  // No default, even when the row names a defaultServiceTier: Codex does
  // not apply that tier when the request omits one, so showing it would
  // claim a speed the session doesn't run.
  return {
    id: speedId,
    label: 'Speed',
    description:
      'When nothing is chosen, Codex uses the speed set in your own Codex settings, or standard.',
    role: 'speed',
    kind: 'select',
    apply: omittedSetting,
    choices
  }
}

const permissionOption = (): SelectOption => {
  const option = sharedPermissionOption({
    apply: sentSetting,
    unavailableReason: 'Not proven yet.',
    descriptions: {
      'accept-edits':
        "Edits in the folder run without asking. So do shell commands in Codex's sandbox, which can also write to temporary folders."
    }
  })
  return {
    ...option,
    choices: option.choices
      .filter(choice => codexLevels.some(level => level === choice.id))
      .map(({ id, label, description }) => ({ id, label, description }))
  }
}

const interactionOption = (): SelectOption => ({
  id: interactionId,
  label: 'Mode',
  role: 'interaction',
  kind: 'select',
  default: defaultInteractionChoiceId,
  apply: omittedSetting,
  choices: [
    { id: defaultInteractionChoiceId, label: 'Default' },
    { id: 'plan', label: 'Plan' }
  ]
})

const successorOf = (row: Row): { id: string; note?: string } | undefined => {
  const id = text(row.upgradeInfo?.model) ?? text(row.upgrade)
  if (id === null) return undefined
  const note =
    text(row.upgradeInfo?.upgradeCopy) ??
    text(row.upgradeInfo?.migrationMarkdown)
  return note === null ? { id } : { id, note }
}

const modelFrom = (
  id: string,
  row: Row,
  recommended: boolean
): CatalogueModel => {
  const successor = successorOf(row)
  const seconds = row.upgradeInfo?.retirementAt
  const retiresAt = typeof seconds === 'number' ? seconds * 1000 : undefined
  const effort = effortOption(row)
  const speed = speedOption(row)
  const description = text(row.description)
  return {
    id,
    ...pick(CodexModelId.parse(id), ['maker', 'family', 'version']),
    contextWindow: ContextWindow.fromTable(codexContextWindows, id),
    displayName: text(row.displayName) ?? id,
    ...(description === null ? {} : { description }),
    recommended,
    ...(row.isDefault === true ? { vendorDefault: true } : {}),
    ...(row.hidden === true ? { hidden: true } : {}),
    ...(successor === undefined ? {} : { successor }),
    ...(retiresAt === undefined ? {} : { retiresAt }),
    options: [
      ...(effort === null ? [] : [effort]),
      ...(speed === null ? [] : [speed]),
      permissionOption(),
      interactionOption()
    ]
  }
}

/**
 * The rows `model/list` returned with hidden models included. Plan is a
 * fixed, unavailable Hyper choice, so it does not require a separate
 * collaboration-mode read. Rows with no slug are not models. A row that
 * cannot be read fails the whole list, so a model is never dropped.
 */
export const catalogueFromVendor = (input: {
  rows: readonly JsonValue[]
  plan: string | null
  fetchedAt: number
}): Catalogue => {
  const parsed = input.rows.map(item => {
    const read = rowSchema.safeParse(item)
    if (!read.success) throw protocolInvalid(read.error)
    return read.data
  })
  const identified = parsed.flatMap(row => {
    const id = text(row.model) ?? text(row.id)
    return id === null ? [] : [{ row, id }]
  })
  const recommended = recommendedIds(
    identified.map(({ id, row }) => ({ id, hidden: row.hidden === true }))
  )
  const defaults = identified.filter(({ row }) => row.isDefault === true)
  const onlyDefault = defaults.length === 1 ? defaults[0] : undefined
  const models = identified.map(({ id, row }) =>
    modelFrom(id, row, recommended.has(id))
  )
  const catalogue = catalogueSchema.safeParse({
    provider: codexProviderId,
    plan: input.plan,
    fetchedAt: input.fetchedAt,
    ...(onlyDefault === undefined ? {} : { defaultModelId: onlyDefault.id }),
    models
  })
  if (!catalogue.success) throw protocolInvalid(catalogue.error)
  return catalogue.data
}

/**
 * The one app-server a catalogue read is already talking to. `readAccount`
 * is `account/read`. The lists run only on a cache miss, on this same probe.
 */
export type CodexCatalogueProbe = {
  readAccount: () => Promise<AccountRead>
  listRows: () => Promise<readonly JsonValue[]>
}

/** Reads the model rows and the plan reported by the same app-server. */
export const catalogueFromProbe = async (input: {
  probe: CodexCatalogueProbe
  now: number
}): Promise<Catalogue> => {
  const rows = await input.probe.listRows()
  const account = accountStatus(await input.probe.readAccount())
  return catalogueFromVendor({
    rows,
    plan: account.kind === 'signed-in' ? account.account.plan : null,
    fetchedAt: input.now
  })
}

/**
 * The service tier a session's settings ask Codex for, or null when
 * they leave the speed unset.
 */
export const codexServiceTierOf = (settings: Settings): string | null => {
  const speed = settings[speedId]
  return typeof speed === 'string' && speed.length > 0 ? speed : null
}

export type CodexApplied = Pick<
  CodexParams['turn/start'],
  'effort' | 'serviceTier'
> & { permission: CodexPermission }

/**
 * The settings a resolved selection sends. Speed left unset has no
 * `serviceTier` key: JSON null would force Codex's "default" sentinel.
 * Effort works the same way: a model with efforts always has one after
 * `Catalogue.resolve` fills a listed model's default effort. An unlisted
 * model can omit it and let Codex choose. Permission uses the same default
 * as the catalogue when the caller did not supply it.
 */
export const codexApplied = (settings: Settings): CodexApplied => {
  for (const id of Object.keys(settings)) {
    if (codexOptionIds.some(known => known === id)) continue
    throw refused(`Codex does not take the setting "${id}".`)
  }
  const effort = settings[effortId]
  const permission = codexPermission(settings[permissionId] ?? unattendedLevel)
  const speed = settings[speedId]
  return {
    ...(effort === undefined ? {} : { effort }),
    ...(speed === undefined ? {} : { serviceTier: speed }),
    permission
  }
}
