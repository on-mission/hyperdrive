import { describe, expect, test } from 'vitest'
import { ClaudeUsage } from '../usage.js'

describe('ClaudeUsage.ofTurn', () => {
  test.each([
    {
      name: 'folds cache read and creation into input',
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 30,
        output_tokens: 5
      },
      expected: { input: 240, cachedRead: 200, cacheCreation: 30, output: 5 }
    },
    {
      name: 'keeps the 1h write tier when present',
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 30,
        cache_creation: { ephemeral_1h_input_tokens: 20 },
        output_tokens: 5
      },
      expected: { input: 40, cacheCreationExtended: 20 }
    },
    {
      name: 'missing input_tokens leaves input null',
      usage: {
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 30,
        output_tokens: 5
      },
      expected: { input: null, cachedRead: 200, cacheCreation: 30, output: 5 },
      missing: ['input_tokens']
    }
  ])('$name', row => {
    expect(ClaudeUsage.ofTurn(row.usage)).toMatchObject({
      kind: 'usage',
      tokens: row.expected,
      ...('missing' in row ? { missing: row.missing } : {})
    })
  })

  test.each([
    {
      name: 'a trailing compaction takes context from the prior message',
      iterations: [
        {
          type: 'message',
          input_tokens: 1,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 3,
          output_tokens: 4
        },
        {
          type: 'compaction',
          input_tokens: 100,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 100
        }
      ],
      context: { kind: 'known', used: 10 }
    },
    {
      name: 'only a compaction has no context',
      iterations: [
        {
          type: 'compaction',
          input_tokens: 100,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 100
        }
      ],
      context: { kind: 'gap', gap: 'no message iteration' }
    }
  ])('$name', ({ iterations, context }) => {
    const result = ClaudeUsage.ofTurn({
      input_tokens: 1,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 1,
      iterations
    })
    expect(result).toMatchObject({ kind: 'usage', context })
  })

  test('a malformed count stays null and the usage is flagged unreadable', () => {
    const result = ClaudeUsage.ofTurn({
      input_tokens: 'ten',
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 5
    })
    expect(result).toMatchObject({
      kind: 'usage',
      tokens: { input: null, output: 5 },
      unreadable: true
    })
  })
})
