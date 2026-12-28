import { capitalize } from 'radash'
import type { ModelMapping } from '../catalogue.js'

const pattern = /^claude-([a-z]+)-(\d+)-(\d+)(?:-\d{8})?$/u

export const ClaudeModelId: ModelMapping = {
  parse(vendorId) {
    const [, family, major, minor] = pattern.exec(vendorId) ?? []
    const read =
      family !== undefined && major !== undefined && minor !== undefined
    return {
      model: vendorId,
      maker: 'Claude',
      family: read ? capitalize(family) : null,
      version: read ? `${major}.${minor}` : null,
      variant: null
    }
  },
  vendorId({ model }) {
    return model
  }
}
