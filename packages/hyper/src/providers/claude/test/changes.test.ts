import { describe, expect, test } from 'vitest'
import { fileChangeOf } from '../changes.js'

const hunk = {
  oldStart: 1,
  oldLines: 1,
  newStart: 1,
  newLines: 1,
  lines: ['-a', '+b']
}

const serialized = '@@ -1,1 +1,1 @@\n-a\n+b'

type FileChangeRow = {
  name: string
  nameOfTool: Parameters<typeof fileChangeOf>[0]
  body: Parameters<typeof fileChangeOf>[1]
  expected: ReturnType<typeof fileChangeOf>
}

describe('fileChangeOf', () => {
  test.each<FileChangeRow>([
    {
      name: 'edit stores the span and ignores originalFile',
      nameOfTool: 'Edit',
      body: {
        filePath: 'a.ts',
        oldString: 'a',
        newString: 'b',
        originalFile: 'whole file'
      },
      expected: {
        kind: 'update',
        path: 'a.ts',
        before: 'a',
        after: 'b'
      }
    },
    {
      name: 'write stores originalFile as before',
      nameOfTool: 'Write',
      body: {
        type: 'update',
        filePath: 'a.ts',
        content: 'next',
        originalFile: 'prev'
      },
      expected: {
        kind: 'update',
        path: 'a.ts',
        before: 'prev',
        after: 'next'
      }
    },
    {
      name: 'a qualifying patch wins over a structured hunk',
      nameOfTool: 'Edit',
      body: {
        filePath: 'a.ts',
        oldString: 'a',
        newString: 'b',
        gitDiff: { patch: 'diff --git a/a.ts b/a.ts\n' },
        structuredPatch: [hunk]
      },
      expected: {
        kind: 'update',
        path: 'a.ts',
        before: 'a',
        after: 'b',
        diff: 'diff --git a/a.ts b/a.ts\n'
      }
    },
    {
      name: 'a non-qualifying patch falls through to the structured hunk',
      nameOfTool: 'Edit',
      body: {
        filePath: 'a.ts',
        oldString: 'a',
        newString: 'b',
        gitDiff: { patch: 'not a diff' },
        structuredPatch: [hunk]
      },
      expected: {
        kind: 'update',
        path: 'a.ts',
        before: 'a',
        after: 'b',
        diff: serialized
      }
    }
  ])('$name', row => {
    expect(fileChangeOf(row.nameOfTool, row.body)).toEqual(row.expected)
  })

  test('a large diff stays complete with its before and after', () => {
    const patch = `diff --git a/a.ts b/a.ts\n${'x'.repeat(40_000)}`
    const change = fileChangeOf('Edit', {
      filePath: 'a.ts',
      oldString: 'a',
      newString: 'b',
      gitDiff: { patch, additions: 9, deletions: 9 }
    })
    expect(change?.kind).toBe('update')
    if (change === undefined || change.kind === 'delete') return
    expect(change.before).toBe('a')
    expect(change.after).toBe('b')
    expect(change.additions).toBeUndefined()
    expect(change.diff).toBe(patch)
  })
})
