import { capitalize, range, shake, tryit } from 'radash'
import { z } from 'zod'
import { instantSchema } from '../events/instant.js'
import { type NamedModel, namedModelSchema } from '../events/model-name.js'
import { describeFailure, HyperFailure, unreachable } from '../failure.js'

export const roleSchema = z.enum([
  'effort',
  'speed',
  'context',
  'permission',
  'interaction'
])

/**
 * What an option controls, so an app can place it without knowing the
 * provider.
 *
 * @useDeclaredType
 */
export type Role = z.infer<typeof roleSchema>

export const whenSchema = z.enum(['start', 'anytime'])

/**
 * When an option can be changed.
 *
 * @useDeclaredType
 */
export type When = z.infer<typeof whenSchema>

export const unsetSchema = z.enum(['omit', 'send-default'])

/**
 * What happens to an option left unset.
 *
 * @useDeclaredType
 */
export type Unset = z.infer<typeof unsetSchema>

export const scopeSchema = z.enum(['session', 'server'])

/**
 * What a change to an option applies to.
 *
 * @useDeclaredType
 */
export type Scope = z.infer<typeof scopeSchema>

const unavailableSchema = z.object({
  reason: z.string().min(1)
})

/**
 * The window a runnable vendor model has by default, before any turn:
 * `vendor` when the vendor reported it in this catalogue read, `hyper`
 * from an observed or exact-id table row, `estimate` from a recorded
 * sibling or API-page basis. An estimate may differ from what a session
 * gets; replaced when a session shows the real figure. Null is unknown.
 */
export const contextWindowSchema = z
  .object({
    tokens: z.number().int().positive(),
    source: z.enum(['vendor', 'hyper', 'estimate'])
  })
  .nullable()

export const choiceSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1).optional(),
  /**
   * The exact vendor model this choice runs, when the vendor lists the
   * model's variants as separate models. Details about it, such as its
   * context window, sit beside it. A consumer never needs it: the
   * provider's mapping builds it from the model and settings.
   */
  vendorId: z.string().min(1).optional(),
  contextWindow: contextWindowSchema.optional(),
  suspends: roleSchema.optional(),
  unavailable: unavailableSchema.optional()
})

/**
 * One value of a select option.
 *
 * @useDeclaredType
 */
export type Choice = z.infer<typeof choiceSchema>

export const applySchema = z.object({
  when: whenSchema,
  unset: unsetSchema,
  scope: scopeSchema
})

/** When a choice takes effect, what an unset one sends, and how far it reaches. */
export type Apply = z.infer<typeof applySchema>

const optionBase = {
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1).optional(),
  role: roleSchema.optional(),
  apply: applySchema
}

export const selectOptionSchema = z.object({
  ...optionBase,
  kind: z.literal('select'),
  choices: z.array(choiceSchema).min(1),
  default: z.string().min(1).optional()
})

/**
 * An option with a fixed list of choices.
 *
 * @useDeclaredType
 */
export type SelectOption = z.infer<typeof selectOptionSchema>

export const permissionLevelIds = [
  'supervised',
  'accept-edits',
  'auto',
  'full'
] as const

export type PermissionLevelId = (typeof permissionLevelIds)[number]

/** The one level that never asks for an approval. */
export const unattendedLevel = 'full' satisfies PermissionLevelId

/** The four permission levels, in catalogue order. */
export const permissionLevels = [
  {
    id: 'supervised',
    label: 'Supervised',
    description: 'Ask before commands and file changes.'
  },
  {
    id: 'accept-edits',
    label: 'Auto-accept edits',
    description: 'Auto-approve edits, ask before other actions.'
  },
  {
    id: 'auto',
    label: 'Auto',
    description:
      'The provider approves routine actions and asks about the rest.'
  },
  {
    id: 'full',
    label: 'Full access',
    description: 'Allow commands and edits without prompts.'
  }
] as const satisfies readonly {
  id: PermissionLevelId
  label: string
  description: string
}[]

/** The permission level with `id`. */
export const permissionLevel = (
  id: PermissionLevelId
): (typeof permissionLevels)[number] => {
  const level = permissionLevels.find(item => item.id === id)
  if (level === undefined) {
    throw new HyperFailure('other', `No permission level "${id}".`)
  }
  return level
}

/**
 * The id of every provider's permission option. Stored settings are kept by
 * option id, so code that must find the level without a catalogue reads
 * this, never a literal.
 */
export const permissionOptionId = 'permission'

/** One provider's permission option. Every level except `full` is unavailable. */
export const permissionOption = (input: {
  apply: Apply
  unavailableReason: string
  descriptions?: Partial<Record<PermissionLevelId, string>>
}): SelectOption => ({
  id: permissionOptionId,
  label: 'Permissions',
  role: 'permission',
  kind: 'select',
  default: unattendedLevel,
  apply: input.apply,
  choices: permissionLevels.map(level => {
    const description = input.descriptions?.[level.id] ?? level.description
    if (level.id === unattendedLevel) {
      return { id: level.id, label: level.label, description }
    }
    return {
      id: level.id,
      label: level.label,
      description,
      unavailable: { reason: input.unavailableReason }
    }
  })
})

/**
 * The catalogue for a host that cannot show approval requests: every
 * permission level that may ask is unavailable for `reason`.
 */
export const withoutApprovals = (
  catalogue: Catalogue,
  reason: string
): Catalogue => ({
  ...catalogue,
  models: catalogue.models.map(model => ({
    ...model,
    options: model.options.map(option =>
      option.kind === 'select' && option.role === 'permission'
        ? {
            ...option,
            choices: option.choices.map(choice =>
              choice.id === unattendedLevel
                ? choice
                : { ...choice, unavailable: { reason } }
            )
          }
        : option
    )
  }))
})

export const booleanOptionSchema = z.object({
  ...optionBase,
  kind: z.literal('boolean'),
  default: z.boolean(),
  unavailable: unavailableSchema.optional()
})

/**
 * An on or off option.
 *
 * @useDeclaredType
 */
export type BooleanOption = z.infer<typeof booleanOptionSchema>

const selectableDefault = (option: SelectOption): boolean => {
  if (option.default === undefined) return true
  const choice = option.choices.find(item => item.id === option.default)
  return choice !== undefined && choice.unavailable === undefined
}

const repeatedId = (ids: readonly string[]): string | undefined =>
  ids.find((id, index) => ids.indexOf(id) !== index)

export const optionSchema = z
  .discriminatedUnion('kind', [selectOptionSchema, booleanOptionSchema])
  .superRefine((option, ctx) => {
    if (
      option.kind === 'boolean' &&
      option.unavailable !== undefined &&
      option.apply.unset === 'send-default'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['unavailable'],
        message: `Option "${option.id}" is unavailable and cannot send a default.`,
        input: option.unavailable
      })
    }
    if (
      option.apply.unset === 'send-default' &&
      option.kind === 'select' &&
      option.default === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['default'],
        message: `Option "${option.id}" sends a default but has none.`,
        input: option
      })
    }
    if (option.kind === 'boolean') return
    const variants = option.choices.filter(
      choice => choice.vendorId !== undefined
    ).length
    if (variants !== 0 && variants !== option.choices.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['choices'],
        message: `Option "${option.id}" names a vendor model on some choices and not others.`,
        input: option.choices
      })
    }
    if (
      variants !== 0 &&
      (option.apply.unset !== 'send-default' || option.apply.when !== 'start')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['apply'],
        message: `Option "${option.id}" picks the vendor model, so it applies at start and sends its default.`,
        input: option.apply
      })
    }
    for (const [index, choice] of option.choices.entries()) {
      if (choice.contextWindow === undefined || choice.vendorId !== undefined)
        continue
      ctx.addIssue({
        code: 'custom',
        path: ['choices', index, 'contextWindow'],
        message: `Choice "${choice.id}" of option "${option.id}" has a context window but names no vendor model.`,
        input: choice.contextWindow
      })
    }
    const repeatedChoice = repeatedId(option.choices.map(choice => choice.id))
    if (repeatedChoice !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['choices'],
        message: `Option "${option.id}" repeats choice "${repeatedChoice}".`,
        input: repeatedChoice
      })
    }
    if (selectableDefault(option)) return
    ctx.addIssue({
      code: 'custom',
      path: ['default'],
      message: `Default "${option.default}" of option "${option.id}" is not a selectable choice.`,
      input: option.default
    })
  })

/**
 * One setting a model offers.
 *
 * @useDeclaredType
 */
export type Option = z.infer<typeof optionSchema>

/** Whether an option's choices each pick an exact vendor model. */
export const isVariantOption = (option: Option): option is SelectOption =>
  option.kind === 'select' &&
  option.choices.some(choice => choice.vendorId !== undefined)

const successorSchema = z.object({
  id: z.string().min(1),
  note: z.string().min(1).optional()
})

/**
 * A description on one line: line breaks and the whitespace around them
 * become one space, the ends are trimmed, and nothing left is absent.
 */
const toOneLineOrUndefined = (value: string): string | undefined => {
  const description = value.replace(/\s*[\r\n\u2028\u2029]+\s*/gu, ' ').trim()
  return description === '' ? undefined : description
}

// Typed as a string on the way in, so `z.input` keeps
// `description?: string | undefined` for callers who write catalogues.
const oneLineDescriptionSchema = z
  .string()
  .transform(toOneLineOrUndefined)
  .optional()

export const catalogueModelSchema = z
  .object({
    id: z.string().min(1),
    /** Who makes it, as people name them: `Claude`, `GPT`, `Gemini`, `Grok`. */
    maker: z.string().min(1),
    /**
     * The family word (`Opus`, `Sol`, `Carbon`, `Build`) and version
     * (`5.5`, `6.1`, `4`). Family is null when the vendor's id has none;
     * both are null when the provider can't read the id.
     */
    family: z.string().min(1).nullable(),
    version: z.string().min(1).nullable(),
    displayName: z.string().min(1),
    /**
     * One line about the model: the vendor's own, or, where the vendor
     * sends none, a sentence the provider writes from the vendor's
     * published model docs. Absent when there is neither.
     */
    description: oneLineDescriptionSchema,
    recommended: z.boolean(),
    vendorDefault: z.literal(true).optional(),
    hidden: z.literal(true).optional(),
    successor: successorSchema.optional(),
    retiresAt: instantSchema.optional(),
    /**
     * The model's window by default. With a variant option, the default
     * choice's; each variant carries its own.
     */
    contextWindow: contextWindowSchema,
    options: z.array(optionSchema)
  })
  .superRefine((model, ctx) => {
    if (model.family !== null && model.version === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['version'],
        message: `Model "${model.id}" has a family and no version.`,
        input: model.version
      })
    }
    if (model.options.filter(isVariantOption).length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['options'],
        message: `Model "${model.id}" has more than one option that picks the vendor model.`,
        input: model.options
      })
    }
    const repeated = repeatedId(model.options.map(option => option.id))
    if (repeated === undefined) return
    ctx.addIssue({
      code: 'custom',
      path: ['options'],
      message: `Model "${model.id}" repeats option "${repeated}".`,
      input: repeated
    })
  })

/**
 * One model a provider lists.
 *
 * @useDeclaredType
 */
export type CatalogueModel = z.infer<typeof catalogueModelSchema>

export const catalogueSchema = z
  .object({
    provider: z.string().min(1),
    plan: z.string().min(1).nullable(),
    fetchedAt: instantSchema,
    defaultModelId: z.string().min(1).optional(),
    models: z.array(catalogueModelSchema)
  })
  .superRefine((catalogue, ctx) => {
    const repeated = repeatedId(catalogue.models.map(model => model.id))
    if (repeated !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['models'],
        message: `Catalogue repeats model "${repeated}".`,
        input: repeated
      })
    }
    if (catalogue.defaultModelId === undefined) return
    const listed = catalogue.models.some(
      model => model.id === catalogue.defaultModelId
    )
    if (listed) return
    ctx.addIssue({
      code: 'custom',
      path: ['defaultModelId'],
      message: `Default model "${catalogue.defaultModelId}" is not in the catalogue.`,
      input: catalogue.defaultModelId
    })
  })

/**
 * The models a provider lists, with their options.
 *
 * @useDeclaredType
 */
export type Catalogue = z.infer<typeof catalogueSchema>

/** Option id to a choice id or a boolean. Shared code never reads the keys. */
export const settingValueSchema = z.union([z.string(), z.boolean()])
export const settingsSchema = z.record(z.string().min(1), settingValueSchema)

export type Settings = z.infer<typeof settingsSchema>

export const selectionSchema = z.object({
  model: z.string().min(1),
  settings: settingsSchema.optional()
})

/**
 * A model and its settings, by option id.
 *
 * @useDeclaredType
 */
export type Selection = z.infer<typeof selectionSchema>

/** The stored shape. Parsing it does not produce a `ResolvedSelection`. */
export const resolvedSelectionSchema = z.object({
  model: z.string().min(1),
  settings: settingsSchema
})

// Not exported: only the two `Catalogue` constructors can build one.
const resolvedSelectionBrand: unique symbol = Symbol('ResolvedSelection')

/**
 * A selection `Catalogue.resolve` has checked, or one
 * `Catalogue.storedSelection` trusted from a session record. `settings`
 * holds only values that are sent.
 * An `omit` option the caller left out is not a key: never null, and
 * never undefined that a serializer would write as null. That is the
 * value stored on the session record, written on `session.started`,
 * sent on the endpoint wire, and handed to a provider. A provider
 * encodes "send nothing" by leaving the vendor field out. On Codex a
 * JSON null service tier means the user chose no tier and overrides
 * their own config; a missing key lets that config apply.
 */
export type ResolvedSelection = z.infer<typeof resolvedSelectionSchema> & {
  readonly [resolvedSelectionBrand]: true
}

const seal = (
  value: z.infer<typeof resolvedSelectionSchema>
): ResolvedSelection => {
  const branded: ResolvedSelection = {
    model: value.model,
    settings: value.settings,
    [resolvedSelectionBrand]: true
  }
  Object.defineProperty(branded, resolvedSelectionBrand, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false
  })
  return branded
}

const filled = (model: CatalogueModel, settings: Settings): Settings => {
  const defaults: Settings = Object.fromEntries(
    model.options.flatMap((option): [string, string | boolean][] => {
      if (Object.hasOwn(settings, option.id)) return []
      if (option.apply.unset !== 'send-default') return []
      if (option.kind === 'boolean') {
        if (option.unavailable !== undefined) return []
        return [[option.id, option.default]]
      }
      if (option.default === undefined) {
        throw new HyperFailure(
          'invalid-request',
          `Option "${option.id}" sends a default but has none.`
        )
      }
      const choice = option.choices.find(item => item.id === option.default)
      if (choice === undefined || choice.unavailable !== undefined) return []
      return [[option.id, option.default]]
    })
  )
  return { ...settings, ...defaults }
}

/**
 * Fill launch defaults for a listed model; keep the caller's values as given.
 */
const resolve = (
  catalogue: Catalogue | undefined,
  selection: Selection
): ResolvedSelection => {
  const model = catalogue?.models.find(item => item.id === selection.model)
  const settings = selection.settings ?? {}
  return seal(
    resolvedSelectionSchema.parse({
      model: selection.model,
      settings: model === undefined ? settings : filled(model, settings)
    })
  )
}

/**
 * Keep stored settings, except ones the target cannot carry. A cleared key
 * takes its listed launch default, if there is one.
 */
const carryOver = (
  catalogue: Catalogue | undefined,
  input: {
    model: string
    stored: Settings
    given: Readonly<Record<string, string | boolean | null>>
    switching?: boolean
  }
): Settings => {
  const model = catalogue?.models.find(item => item.id === input.model)
  const settings: Settings = shake(input.given, value => value === null)
  for (const [key, value] of Object.entries(input.stored)) {
    if (Object.hasOwn(input.given, key)) continue
    if (input.switching) {
      const option = model?.options.find(item => item.id === key)
      const offered =
        option?.kind === 'boolean'
          ? typeof value === 'boolean' && option.unavailable === undefined
          : option?.kind === 'select' &&
            typeof value === 'string' &&
            option.choices.some(
              choice => choice.id === value && choice.unavailable === undefined
            )
      if (!offered) continue
    }
    if (
      (key === 'effort' || key === 'speed') &&
      model !== undefined &&
      !model.options.some(option => option.id === key)
    )
      continue
    settings[key] = value
  }
  if (
    model !== undefined &&
    Object.values(input.given).some(value => value === null)
  ) {
    const defaults = filled(model, {})
    for (const [key, value] of Object.entries(input.given))
      if (value === null && defaults[key] !== undefined)
        settings[key] = defaults[key]
  }
  return settings
}

/**
 * A selection stored on a session record. Resolved at start; trusted on
 * resume, because the conversation already started with it and a resume
 * must not fail over a catalogue change. An encoder must refuse, with a
 * plain failure, any setting value it has no selectable encoding for. It
 * must never apply it and never ignore it.
 */
const storedSelection = (record: {
  model: string
  settings: Settings
}): ResolvedSelection => seal(resolvedSelectionSchema.parse(record))

type CatalogueMembers = {
  resolve: (
    catalogue: Catalogue | undefined,
    selection: Selection
  ) => ResolvedSelection
  storedSelection: (record: {
    model: string
    settings: Settings
  }) => ResolvedSelection
  carryOver: typeof carryOver
  permissionOptionId: typeof permissionOptionId
}

export const Catalogue: CatalogueMembers = {
  resolve,
  storedSelection,
  carryOver,
  permissionOptionId
}

/**
 * What a provider's mapping reads from one vendor model id. `model` is
 * the catalogue model it belongs to. `variant` is the choice it is, when
 * the vendor lists a model's variants as separate models
 * (`gemini-4-carbon-high` is `effort: high` of `gemini-4-carbon`).
 */
export type ModelName<V extends ModelVariant = never> = {
  model: string
  maker: string
  family: string | null
  version: string | null
  variant: V | null
}

/**
 * Orders two dotted version strings part by part as numbers (`6.10` is
 * after `6.9`). A missing or non-numeric part counts as 0. Negative when
 * `a` is older, positive when newer, 0 when the same.
 */
export const compareVersions = (a: string, b: string): number => {
  const parts = (version: string): number[] =>
    version.split('.').map(part => {
      const value = Number(part)
      return Number.isFinite(value) ? value : 0
    })
  const left = parts(a)
  const right = parts(b)
  // `split` always yields a part, so the inclusive range is never empty.
  for (const index of range(Math.max(left.length, right.length) - 1)) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * One choice a vendor model id names. Each mapping narrows it to its own
 * option and choice literals; one whose ids name no variant keeps the
 * default `never`, so its `variant` is always null.
 */
export type ModelVariant = { option: string; choice: string }

/**
 * Each provider's one way to map model ids, used both ways. Nothing else
 * in a provider parses or builds a vendor model id. `parse` never fails:
 * an id it can't read is its own model, with null family and version.
 * `vendorId` is the exact model to send for a selection; it needs no
 * catalogue, so a resumed session builds the same id it started with.
 */
export type ModelMapping<V extends ModelVariant = never> = {
  parse: (vendorId: string) => ModelName<V>
  vendorId: (selection: ResolvedSelection) => string
}

// A vendor id no mapping read: its own model, made by the id's first word.
const unreadModelName = (vendorId: string): NamedModel => {
  const id = vendorId.length === 0 ? 'unknown' : vendorId
  return {
    id,
    maker: capitalize(id.split('-')[0] || id),
    family: null,
    version: null
  }
}

// Parsers already reported as broken. A plug-in's parser runs on every
// session listing and usage read, so it is reported once, not per call.
const parsedNameSchema = namedModelSchema.omit({ id: true })

const brokenParsers = new WeakSet<ModelMapping<ModelVariant>['parse']>()

const reportBrokenParser = (
  parse: ModelMapping<ModelVariant>['parse'],
  vendorId: string,
  problem: string
): void => {
  if (brokenParsers.has(parse)) return
  brokenParsers.add(parse)
  process.stderr.write(
    `${`hyper: a provider's model id parser failed on ${JSON.stringify(vendorId)}: ${problem}. Its models are named unread.`}\n`
  )
}

/**
 * The facts Hyper reports for a vendor model id, read with the provider's
 * mapping. A provider without one, or an empty id, gets an unread name.
 * So does an id the mapping throws on or reads into something that is not
 * a model name: a provider's parser can't break naming for the others.
 */
export const resolveModelName = (
  vendorId: string,
  parse: ModelMapping<ModelVariant>['parse'] | undefined
): NamedModel => {
  if (vendorId.length === 0 || parse === undefined)
    return unreadModelName(vendorId)
  const [error, name] = tryit(parse)(vendorId)
  if (error !== undefined) {
    reportBrokenParser(
      parse,
      vendorId,
      describeFailure(error).message || 'it threw without a reason'
    )
    return unreadModelName(vendorId)
  }
  // A plug-in's parser is typed, not trusted: check what it returned.
  const read = parsedNameSchema.safeParse(name)
  if (!read.success) {
    reportBrokenParser(parse, vendorId, 'it did not return a model name')
    return unreadModelName(vendorId)
  }
  return { id: vendorId, ...read.data }
}

/**
 * The name Hyper gives a model whose vendor names only its variants:
 * maker, version and family (`Gemini 4 Carbon`). Null when the id was
 * not read.
 */
export const composedName = (
  name: Pick<ModelName, 'maker' | 'family' | 'version'>
): string | null => {
  if (name.version === null) return null
  return [name.maker, name.version, name.family]
    .filter(part => part !== null)
    .join(' ')
}
