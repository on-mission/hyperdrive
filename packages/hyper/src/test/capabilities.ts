import type { ProviderSupport } from '../providers/index.js'

/**
 * Explicit no-capability declaration for tests. Each test opts into the
 * flags it needs. This is not a production fallback.
 */
export const noCapabilities = {
  changeModel: false,
  handoff: { deliver: false, inlineContext: false },
  fork: { latest: false, throughTurn: false, ephemeral: false },
  hostTools: false,
  vendorTurns: false,
  work: false,
  turnDiff: false,
  continueTurn: false,
  limitReset: 'none',
  questions: false,
  approvalNotes: false,
  toolImages: false,
  toolUi: false,
  messageKinds: ['user'],
  commandsFromText: false,
  compaction: false,
  goals: false,
  commands: false,
  vendorTools: {
    changeable: true,
    helpers: ['leave'],
    questions: ['leave']
  }
} as const satisfies ProviderSupport
