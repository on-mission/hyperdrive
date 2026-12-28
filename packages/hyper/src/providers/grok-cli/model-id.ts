import { capitalize } from 'radash'
import type { ModelMapping } from '../catalogue.js'

/**
 * Grok's speed option: its key and the two choices. A `fast` choice is
 * the vendor id with `-fast` on the end; `standard` is the bare id.
 */
const speed = { option: 'speed', fast: 'fast', standard: 'standard' } as const

/** The variant a Grok vendor id names: its speed choice. */
export type GrokVariant = {
  option: typeof speed.option
  choice: typeof speed.fast | typeof speed.standard
}

const pattern = /^grok-(\d+\.\d+)(?:-((?!fast$)[a-z]+))?(-fast)?$/u

export const GrokModelId: ModelMapping<GrokVariant> & {
  speed: typeof speed
} = {
  speed,
  parse(vendorId) {
    const [, version, family, fast] = pattern.exec(vendorId) ?? []
    if (version === undefined)
      return {
        model: vendorId,
        maker: 'Grok',
        family: null,
        version: null,
        variant: null
      }
    return {
      model: `grok-${version}${family === undefined ? '' : `-${family}`}`,
      maker: 'Grok',
      family: family === undefined ? null : capitalize(family),
      version,
      variant: {
        option: speed.option,
        choice: fast === undefined ? speed.standard : speed.fast
      }
    }
  },
  vendorId({ model, settings }) {
    const value = settings[speed.option]
    return value === undefined || value === speed.standard
      ? model
      : `${model}-${String(value)}`
  }
}
