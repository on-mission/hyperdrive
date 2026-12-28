import type { ContextWindowRow } from '../context-window.js'

/**
 * Hyper's judgment, not a vendor fact: the size tier each Codex id's tier
 * word stands for. A `siblings-min` estimate takes the smallest window
 * observed on models of the same tier; an id whose tier word is not here
 * gets no estimate.
 */
export const codexTiers: Readonly<Record<string, 'large' | 'small'>> = {
  sol: 'large',
  astra: 'large',
  luna: 'small',
  terra: 'small'
}

export const codexContextWindows: Readonly<Record<string, ContextWindowRow>> = {
  'gpt-6.2-astra': {
    tokens: 475_000,
    reviewedAt: '2026-12-09',
    basis: { kind: 'siblings-min', tier: 'large', ids: ['gpt-6.2-sol'] }
  },
  'gpt-5.6-sol': {
    tokens: 475_000,
    reviewedAt: '2026-12-09',
    basis: { kind: 'siblings-min', tier: 'large', ids: ['gpt-6.2-sol'] }
  },
  'gpt-6-luna': {
    tokens: 258_400,
    reviewedAt: '2026-12-09',
    observed: {
      from: 'provider research capture: context-size/captures/codex-gpt-6-luna-2026-12-09.events.jsonl',
      date: '2026-12-09'
    }
  },
  'gpt-6-astra': {
    tokens: 475_000,
    reviewedAt: '2026-12-09',
    basis: { kind: 'siblings-min', tier: 'large', ids: ['gpt-6.2-sol'] }
  },
  'gpt-6-sol': {
    tokens: 475_000,
    reviewedAt: '2026-12-09',
    basis: { kind: 'siblings-min', tier: 'large', ids: ['gpt-6.2-sol'] }
  },
  'gpt-6.1-terra': {
    tokens: 258_400,
    reviewedAt: '2026-12-09',
    basis: {
      kind: 'siblings-min',
      tier: 'small',
      ids: ['gpt-5.6-luna', 'gpt-6-luna']
    }
  },
  'gpt-5.6-terra': {
    tokens: 258_400,
    reviewedAt: '2026-12-09',
    basis: {
      kind: 'siblings-min',
      tier: 'small',
      ids: ['gpt-5.6-luna', 'gpt-6-luna']
    }
  },
  'gpt-5.6-luna': {
    tokens: 258_400,
    reviewedAt: '2026-12-09',
    observed: {
      from: 'provider research capture: context-size/captures/codex-gpt-5.6-luna-2026-12-09.events.jsonl',
      date: '2026-12-09'
    }
  },
  'gpt-6.2-sol': {
    tokens: 475_000,
    reviewedAt: '2026-12-09',
    observed: {
      from: 'provider research capture: approvals/frames/codex/01-supervised-command-accept.jsonl',
      date: '2026-12-09'
    }
  },
  'gpt-6.1-sol': {
    tokens: 500_000,
    reviewedAt: '2026-12-09',
    sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6.1-sol'
  }
}
