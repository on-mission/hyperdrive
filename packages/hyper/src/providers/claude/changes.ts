import { z } from 'zod'
import { Patch } from '../../events/bodies.js'
import type { JsonValue } from '../../events/json.js'
import type { FileChange } from '../../events/schema.js'
import { unreachable } from '../../failure.js'
import { recordOf } from './fields.js'

const countField = z.number().int().nonnegative().optional().catch(undefined)

const gitDiffSchema = z.object({
  patch: z.string().optional().catch(undefined),
  additions: countField,
  deletions: countField
})

const hunkSchema = z.object({
  oldStart: z.number(),
  oldLines: z.number(),
  newStart: z.number(),
  newLines: z.number(),
  lines: z.array(z.string())
})

const editSchema = z.object({
  filePath: z.string().min(1),
  oldString: z.string().optional().catch(undefined),
  newString: z.string().optional().catch(undefined)
})

const writeSchema = z.object({
  type: z.enum(['create', 'update']),
  filePath: z.string().min(1),
  content: z.string().optional().catch(undefined),
  originalFile: z.string().nullable().optional().catch(undefined)
})

const patchPrefixes = ['diff --git ', '--- ', '@@ '] as const

type Hunk = z.infer<typeof hunkSchema>

type GitDiff = z.infer<typeof gitDiffSchema>

type Span = Pick<
  FileChange,
  'before' | 'after' | 'diff' | 'additions' | 'deletions'
>

const qualifies = (patch: string): boolean =>
  patchPrefixes.some(prefix => patch.startsWith(prefix))

const prefixed = (line: string): boolean =>
  line.startsWith('+') ||
  line.startsWith('-') ||
  line.startsWith(' ') ||
  line.startsWith('\\')

const serializeHunks = (hunks: readonly Hunk[]): string | undefined => {
  if (hunks.length === 0) return undefined
  if (!hunks.every(hunk => hunk.lines.every(prefixed))) return undefined
  return hunks
    .map(hunk =>
      [
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
        ...hunk.lines
      ].join('\n')
    )
    .join('\n')
}

const parseHunks = (value: JsonValue | undefined): Hunk[] | undefined => {
  if (value === undefined) return undefined
  const parsed = z.array(hunkSchema).safeParse(value)
  return parsed.success ? parsed.data : undefined
}

const parseGit = (value: JsonValue | undefined): GitDiff | undefined => {
  if (value === undefined) return undefined
  const parsed = gitDiffSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

const changeOf = (
  kind: 'add' | 'update',
  path: string,
  span: Span
): FileChange => {
  const fields = {
    path,
    ...(span.before === undefined ? {} : { before: span.before }),
    ...(span.after === undefined ? {} : { after: span.after }),
    ...(span.diff === undefined ? {} : { diff: span.diff }),
    ...(span.additions === undefined ? {} : { additions: span.additions }),
    ...(span.deletions === undefined ? {} : { deletions: span.deletions })
  }
  switch (kind) {
    case 'add':
      return { kind, ...fields }
    case 'update':
      return { kind, ...fields }
    default:
      return unreachable(kind)
  }
}

/**
 * A qualifying `gitDiff.patch` wins. A patch with a NUL (a binary body) is
 * chosen even when it does not qualify, so `Patch.store` drops `diff` and it
 * never falls through to `structuredPatch`. Counts are copied only when both
 * spans are absent and this entry has no diff.
 */
const diffAndCounts = (
  git: GitDiff | undefined,
  hunks: readonly Hunk[] | undefined,
  spansAbsent: boolean
): Span => {
  const patch = git?.patch
  const chosen =
    patch !== undefined && (qualifies(patch) || patch.includes('\u0000'))
      ? patch
      : serializeHunks(hunks ?? [])
  const stored = chosen === undefined ? undefined : Patch.store(chosen)
  const diff = stored === undefined || stored === null ? undefined : stored
  const counts = spansAbsent && diff === undefined
  return {
    ...(diff === undefined ? {} : { diff }),
    ...(counts && git?.additions !== undefined
      ? { additions: git.additions }
      : {}),
    ...(counts && git?.deletions !== undefined
      ? { deletions: git.deletions }
      : {})
  }
}

const editChange = (body: JsonValue): FileChange | undefined => {
  const parsed = editSchema.safeParse(body)
  if (!parsed.success) return undefined
  const record = recordOf(body)
  const before = parsed.data.oldString
  const after = parsed.data.newString
  return changeOf('update', parsed.data.filePath, {
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...diffAndCounts(
      parseGit(record === undefined ? undefined : record['gitDiff']),
      parseHunks(record === undefined ? undefined : record['structuredPatch']),
      before === undefined && after === undefined
    )
  })
}

const writeKind = (type: 'create' | 'update'): 'add' | 'update' => {
  switch (type) {
    case 'create':
      return 'add'
    case 'update':
      return 'update'
    default:
      return unreachable(type)
  }
}

const writeChange = (body: JsonValue): FileChange | undefined => {
  const parsed = writeSchema.safeParse(body)
  if (!parsed.success) return undefined
  const record = recordOf(body)
  const before =
    parsed.data.originalFile === null ? undefined : parsed.data.originalFile
  const after = parsed.data.content
  return changeOf(writeKind(parsed.data.type), parsed.data.filePath, {
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...diffAndCounts(
      parseGit(record === undefined ? undefined : record['gitDiff']),
      parseHunks(record === undefined ? undefined : record['structuredPatch']),
      before === undefined && after === undefined
    )
  })
}

/** Edit and Write only. NotebookEdit is not a file diff. */
export const fileChangeOf = (
  name: 'Edit' | 'Write',
  body: JsonValue
): FileChange | undefined => {
  switch (name) {
    case 'Edit':
      return editChange(body)
    case 'Write':
      return writeChange(body)
    default:
      return unreachable(name)
  }
}

const bashFileSchema = z.object({
  filePath: z.string().min(1),
  hunks: z.array(hunkSchema).optional().catch(undefined),
  created: z.boolean().optional().catch(undefined),
  deleted: z.boolean().optional().catch(undefined)
})

const pathList = z.array(z.string()).optional().catch(undefined)

const bashEditDiffSchema = z.object({
  unavailable: z.boolean().optional().catch(undefined),
  files: z.array(z.unknown()),
  changedFiles: pathList,
  createdFiles: pathList,
  deletedFiles: pathList
})

const bashKind = (file: z.infer<typeof bashFileSchema>) =>
  file.created === true ? 'add' : file.deleted === true ? 'delete' : 'update'

/**
 * The files a Bash command changed, as Claude reports them in the result's
 * `bashEditDiff` (sent only when the person's Claude has
 * `bashEditDiffEnabled` on, in a git repository). One change per file in
 * `files`, its hunks as given, then one without a diff for each path
 * `changedFiles` names beyond those. No field, `unavailable`, or no file
 * named means no changes: nothing is worked out from the command.
 */
export const bashChanges = (body: JsonValue): FileChange[] | undefined => {
  const report = bashEditDiffSchema.safeParse(recordOf(body)?.['bashEditDiff'])
  if (!report.success || report.data.unavailable === true) return undefined
  const { changedFiles, createdFiles, deletedFiles } = report.data
  const detailed = report.data.files.flatMap((value): FileChange[] => {
    const file = bashFileSchema.safeParse(value)
    if (!file.success) return []
    const text = serializeHunks(file.data.hunks ?? [])
    const stored = text === undefined ? null : Patch.store(text)
    return [
      {
        kind: bashKind(file.data),
        path: file.data.filePath,
        ...(stored === null ? {} : { diff: stored })
      }
    ]
  })
  const shown = new Set(detailed.map(change => change.path))
  const named = (changedFiles ?? [])
    .filter(path => path.length > 0 && !shown.has(path))
    .map(
      (path): FileChange => ({
        kind: createdFiles?.includes(path)
          ? 'add'
          : deletedFiles?.includes(path)
            ? 'delete'
            : 'update',
        path
      })
    )
  const changes = [...detailed, ...named]
  return changes.length === 0 ? undefined : changes
}

/** Server text-editor str-replace. No path means no change. */
export const editorStrReplaceChange = (input: {
  path: string | undefined
  before: string | undefined
  after: string | undefined
  lines: readonly string[] | null
  oldStart: number | null
  oldLines: number | null
  newStart: number | null
  newLines: number | null
}): FileChange | undefined => {
  if (input.path === undefined || input.path.length === 0) return undefined
  const hunk =
    input.lines === null ||
    input.oldStart === null ||
    input.oldLines === null ||
    input.newStart === null ||
    input.newLines === null
      ? undefined
      : serializeHunks([
          {
            oldStart: input.oldStart,
            oldLines: input.oldLines,
            newStart: input.newStart,
            newLines: input.newLines,
            lines: [...input.lines]
          }
        ])
  const stored = hunk === undefined ? undefined : Patch.store(hunk)
  const diff = stored === undefined || stored === null ? undefined : stored
  return changeOf('update', input.path, {
    ...(input.before === undefined ? {} : { before: input.before }),
    ...(input.after === undefined ? {} : { after: input.after }),
    ...(diff === undefined ? {} : { diff })
  })
}
