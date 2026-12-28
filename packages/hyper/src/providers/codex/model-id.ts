import { capitalize } from 'radash'
import type { ModelMapping } from '../catalogue.js'

const pattern = /^gpt-(\d+(?:\.\d+)?)-([a-z]+)$/u

export const CodexModelId: ModelMapping = {
  parse(vendorId) {
    const [, version, family] = pattern.exec(vendorId) ?? []
    const read = version !== undefined && family !== undefined
    return {
      model: vendorId,
      maker: vendorId.startsWith('gpt-')
        ? 'GPT'
        : capitalize(vendorId.split('-')[0] ?? vendorId),
      family: read ? capitalize(family) : null,
      version: read ? version : null,
      variant: null
    }
  },
  vendorId({ model }) {
    return model
  }
}
