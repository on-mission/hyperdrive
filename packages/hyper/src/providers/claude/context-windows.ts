import type { ContextWindowRow } from '../context-window.js'

export const claudeContextWindows: Readonly<Record<string, ContextWindowRow>> =
  {
    'claude-opus-5-5': {
      tokens: 1_000_000,
      reviewedAt: '2026-12-09',
      basis: {
        kind: 'api-page',
        sourceUrl:
          'https://platform.claude.com/docs/en/models/opus-5-5/overview'
      }
    },
    'claude-fable-5-2': {
      tokens: 1_000_000,
      reviewedAt: '2026-12-09',
      basis: {
        kind: 'api-page',
        sourceUrl:
          'https://platform.claude.com/docs/en/models/fable-5-2/overview'
      }
    },
    'claude-sonnet-5-5': {
      tokens: 1_000_000,
      reviewedAt: '2026-12-09',
      basis: {
        kind: 'api-page',
        sourceUrl:
          'https://platform.claude.com/docs/en/models/sonnet-5-5/overview'
      }
    },
    'claude-opus-4-6': {
      tokens: 1_000_000,
      reviewedAt: '2026-12-09',
      basis: {
        kind: 'api-page',
        sourceUrl:
          'https://platform.claude.com/docs/en/models/opus-4-6/overview'
      }
    },
    'claude-opus-4-8': {
      tokens: 1_000_000,
      reviewedAt: '2026-12-09',
      basis: {
        kind: 'api-page',
        sourceUrl:
          'https://platform.claude.com/docs/en/models/opus-4-8/overview'
      }
    },
    'claude-sonnet-4-6': {
      tokens: 1_000_000,
      reviewedAt: '2026-12-09',
      basis: {
        kind: 'api-page',
        sourceUrl:
          'https://platform.claude.com/docs/en/models/sonnet-4-6/overview'
      }
    },
    'claude-haiku-4-5-20251001': {
      tokens: 200_000,
      reviewedAt: '2026-12-09',
      basis: {
        kind: 'api-page',
        sourceUrl:
          'https://platform.claude.com/docs/en/models/haiku-4-5/overview'
      }
    },
    'claude-haiku-5-5': {
      tokens: 1_000_000,
      reviewedAt: '2026-12-09',
      basis: {
        kind: 'api-page',
        sourceUrl:
          'https://platform.claude.com/docs/en/models/haiku-5-5/overview'
      }
    }
  }
