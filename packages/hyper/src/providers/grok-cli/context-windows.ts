import type { ContextWindowRow } from '../context-window.js'

export const grokContextWindows: Readonly<Record<string, ContextWindowRow>> = {
  'grok-4.5-build-fast': {
    tokens: 256_000,
    reviewedAt: '2026-12-09',
    basis: {
      kind: 'siblings',
      ids: ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5']
    }
  },
  'grok-3.1': {
    tokens: 256_000,
    reviewedAt: '2026-12-09',
    basis: {
      kind: 'siblings',
      ids: ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5']
    }
  },
  // Grok lists 256,000 and 500,000 as selectable windows for grok-4.7;
  // 256,000 is the one the session gets by default.
  'grok-4.7': {
    tokens: 256_000,
    reviewedAt: '2026-12-09',
    observed: {
      from: 'provider research capture: approvals/frames/grok/handshake.jsonl',
      date: '2026-12-09'
    }
  },
  'grok-4.7-build-fast': {
    tokens: 256_000,
    reviewedAt: '2026-12-09',
    observed: {
      from: 'provider research capture: approvals/frames/grok/handshake.jsonl',
      date: '2026-12-09'
    }
  },
  'grok-4.6': {
    tokens: 256_000,
    reviewedAt: '2026-12-09',
    observed: {
      from: 'provider research capture: approvals/frames/grok/handshake.jsonl',
      date: '2026-12-09'
    }
  },
  'grok-4.5': {
    tokens: 256_000,
    reviewedAt: '2026-12-09',
    observed: {
      from: 'provider research capture: approvals/frames/grok/handshake.jsonl',
      date: '2026-12-09'
    }
  }
}
