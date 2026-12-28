import { capitalize } from 'radash'
import type { ModelMapping, ModelName } from '../catalogue.js'

/**
 * Antigravity's effort option: its key and the levels a vendor id can
 * end in, lowest first (`gemini-4-carbon-high` is `high`).
 */
const effort = {
  option: 'effort',
  levels: ['low', 'medium', 'high', 'xhigh']
} as const

/** One effort level a vendor id can end in. */
export type AntigravityLevel = (typeof effort.levels)[number]

/** The variant an Antigravity vendor id names: its effort level. */
export type AntigravityVariant = {
  option: typeof effort.option
  choice: AntigravityLevel
}

const isLevel = (value: string): value is AntigravityLevel =>
  effort.levels.some(level => level === value)

const pattern = new RegExp(
  `^gemini-(\\d+(?:\\.\\d+)?)-([a-z]+?)(?:-(${effort.levels.join('|')}))?$`,
  'u'
)

/** An id the pattern does not fit: its own model, named for its first word. */
const unread = (vendorId: string): ModelName<AntigravityVariant> => ({
  model: vendorId,
  maker: capitalize(vendorId.split('-')[0] ?? vendorId),
  family: null,
  version: null,
  variant: null
})

export const AntigravityModelId: ModelMapping<AntigravityVariant> & {
  effort: typeof effort
} = {
  effort,
  parse(vendorId) {
    const [, version, family, level] = pattern.exec(vendorId) ?? []
    if (version === undefined || family === undefined) return unread(vendorId)
    return {
      model: `gemini-${version}-${family}`,
      maker: 'Gemini',
      family: capitalize(family),
      version,
      variant:
        level === undefined || !isLevel(level)
          ? null
          : { option: effort.option, choice: level }
    }
  },
  vendorId({ model, settings }) {
    const level = settings[effort.option]
    return typeof level === 'string' && isLevel(level)
      ? `${model}-${level}`
      : model
  }
}
