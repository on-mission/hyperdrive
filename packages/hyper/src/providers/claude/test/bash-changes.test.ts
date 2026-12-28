import { expect, test } from 'vitest'
import type { JsonValue } from '../../../events/json.js'
import { clientToolBody } from '../tool-body.js'

// Bash results as Claude Code 2.1.352 sent them with bashEditDiffEnabled on.
const work = '/private/tmp/hyper-feat-claude-bash-changes-k4/work'
const output = {
  stdout: '',
  stderr: '',
  interrupted: false,
  isImage: false,
  noOutputExpected: true
}
const compound = {
  ...output,
  bashEditDiff: {
    files: [
      {
        filePath: `${work}/a.txt`,
        hunks: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['-alpha', '+alpha two']
          }
        ]
      },
      {
        filePath: `${work}/d.txt`,
        hunks: [
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: 1,
            lines: ['+delta']
          }
        ],
        created: true
      }
    ],
    moreFiles: 0,
    changedFiles: [`${work}/a.txt`, `${work}/d.txt`],
    createdFiles: [`${work}/d.txt`],
    screened: false
  }
}
const bashChanges = (body: JsonValue) =>
  clientToolBody('Bash', body, undefined, '(Bash completed with no output)')
    .body.changes

const removed = {
  ...output,
  bashEditDiff: {
    files: [
      {
        filePath: `${work}/e.txt`,
        hunks: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 0,
            lines: ['-echo']
          }
        ],
        deleted: true
      }
    ],
    moreFiles: 0,
    changedFiles: [`${work}/e.txt`],
    deletedFiles: [`${work}/e.txt`],
    screened: false
  }
}

test("a Bash result's bashEditDiff becomes one change per file, with Claude's hunks", () => {
  expect(bashChanges(compound)).toEqual([
    {
      kind: 'update',
      path: `${work}/a.txt`,
      diff: '@@ -1,1 +1,1 @@\n-alpha\n+alpha two'
    },
    { kind: 'add', path: `${work}/d.txt`, diff: '@@ -0,0 +1,1 @@\n+delta' }
  ])
  expect(bashChanges(removed)).toEqual([
    { kind: 'delete', path: `${work}/e.txt`, diff: '@@ -1,1 +1,0 @@\n-echo' }
  ])
})

// Not seen live: Claude gives hunks for one file and names two more.
test('a file Claude names in changedFiles without hunks is a change with no diff', () => {
  expect(
    bashChanges({
      ...output,
      bashEditDiff: {
        files: compound.bashEditDiff.files.slice(0, 1),
        moreFiles: 2,
        changedFiles: [`${work}/a.txt`, `${work}/n.txt`, `${work}/gone.txt`],
        createdFiles: [`${work}/n.txt`],
        deletedFiles: [`${work}/gone.txt`],
        screened: false
      }
    })
  ).toEqual([
    {
      kind: 'update',
      path: `${work}/a.txt`,
      diff: '@@ -1,1 +1,1 @@\n-alpha\n+alpha two'
    },
    { kind: 'add', path: `${work}/n.txt` },
    { kind: 'delete', path: `${work}/gone.txt` }
  ])
})

test('no bashEditDiff, or an unavailable one, means no changes', () => {
  expect(bashChanges(output)).toBeUndefined()
  expect(
    bashChanges({
      ...output,
      bashEditDiff: { files: [], moreFiles: 0, unavailable: true }
    })
  ).toBeUndefined()
})
