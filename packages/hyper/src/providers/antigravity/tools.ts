import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { type JsonValue, jsonValueSchema } from '../../events/json.js'
import { commandToolSubject, type ImageRef } from '../../events/schema.js'
import { AntigravityToolCall } from './tool-call.js'

/**
 * agy's own tool calls, as `session/update` frames, turned into Hyper's tool
 * events. Pure: the same update always gives the same events. Every field is
 * read on its own, so a missing or odd field leaves only that value out.
 */

const text = z.string().min(1).nullish().catch(null)

const toolUpdate = z.object({
  sessionUpdate: z.enum(['tool_call', 'tool_call_update']),
  toolCallId: z.string().min(1),
  name: text,
  title: text,
  kind: z.enum(['edit', 'execute']).nullish().catch(null),
  status: z
    .enum(['pending', 'in_progress', 'completed', 'failed', 'cancelled'])
    .nullish()
    .catch(null),
  rawInput: jsonValueSchema.optional(),
  args: jsonValueSchema.optional(),
  locations: z
    .array(z.object({ path: z.string().min(1) }))
    .optional()
    .catch(undefined),
  content: z.array(jsonValueSchema).optional().catch(undefined)
})

export type ToolUpdate = z.infer<typeof toolUpdate>

/** The text of the content blocks agy sent, joined in order. */
const outputText = (content: readonly JsonValue[] | undefined): string => {
  const parts: string[] = []
  for (const block of content ?? []) {
    if (block === null || typeof block !== 'object' || Array.isArray(block))
      continue
    const inner = block['content']
    if (
      inner !== null &&
      typeof inner === 'object' &&
      !Array.isArray(inner) &&
      typeof inner['text'] === 'string'
    )
      parts.push(inner['text'])
  }
  return parts.join('')
}

/**
 * The image blocks in a call's content, as ACP carries them:
 * `{ type: 'content', content: { type: 'image', data, mimeType, uri? } }`.
 * Read from the protocol; agy has not been seen to send one.
 */
const imagesOf = (content: readonly JsonValue[] | undefined): ImageRef[] =>
  (content ?? []).flatMap((block): ImageRef[] => {
    if (block === null || typeof block !== 'object' || Array.isArray(block))
      return []
    const inner = block['content']
    if (
      block['type'] !== 'content' ||
      inner === null ||
      inner === undefined ||
      typeof inner !== 'object' ||
      Array.isArray(inner) ||
      inner['type'] !== 'image'
    )
      return []
    const data = inner['data']
    const uri = inner['uri']
    const mimeType = inner['mimeType']
    const typed =
      typeof mimeType === 'string' && mimeType.length > 0
        ? { mediaType: mimeType }
        : {}
    if (typeof data === 'string' && data.length > 0)
      return [
        {
          data,
          ...(typeof uri === 'string' && uri.length > 0 ? { url: uri } : {}),
          ...typed
        }
      ]
    return typeof uri === 'string' && uri.length > 0
      ? [{ url: uri, ...typed }]
      : []
  })

/** A whole line agy puts in a tool result in place of an image it saved to a file. */
const offloadedLine = /^\[Resource offloaded to (file:\/\/\S+)\]$/u

/**
 * The images agy saved to files instead of returning them: each line of the
 * result that is exactly `[Resource offloaded to file:///…]` is that file's
 * path. The file is not read; the text stays as agy gave it.
 */
const offloadedImagesOf = (text: string): ImageRef[] =>
  text.split('\n').flatMap((line): ImageRef[] => {
    const match = offloadedLine.exec(line.trim())
    if (match?.[1] === undefined) return []
    try {
      return [{ path: fileURLToPath(match[1]) }]
    } catch {
      return []
    }
  })

/** The file changes a call's diff blocks describe, with the diff's own text. */
const changesOf = (content: readonly JsonValue[] | undefined) => {
  const changes: {
    path: string
    kind: 'add' | 'update'
    before?: string
    after?: string
  }[] = []
  for (const block of content ?? []) {
    const diff = AntigravityToolCall.diffBlock.safeParse(block)
    if (!diff.success || typeof diff.data.path !== 'string') continue
    const fields = block as Record<string, JsonValue>
    const oldText = fields['oldText']
    const newText = fields['newText']
    changes.push({
      path: diff.data.path,
      kind: oldText === undefined || oldText === null ? 'add' : 'update',
      ...(typeof oldText === 'string' ? { before: oldText } : {}),
      ...(typeof newText === 'string' ? { after: newText } : {})
    })
  }
  return changes
}

/** Each call's subject: the command's first line, or the one path an edit names. */
const subjectOf = (tool: ToolUpdate): string | undefined => {
  if (tool.kind === 'execute') {
    const { raw, echo } = AntigravityToolCall.command(tool)
    if (raw !== undefined && echo !== undefined && raw !== echo)
      return undefined
    const command = raw ?? echo
    return typeof command === 'string'
      ? (commandToolSubject(command) ?? undefined)
      : undefined
  }
  if (tool.kind === 'edit') {
    const paths = [
      ...AntigravityToolCall.writeTargets(tool),
      ...AntigravityToolCall.locations(tool)
    ].filter(
      (path): path is string => typeof path === 'string' && path.length > 0
    )
    const unique = new Set(paths)
    return unique.size === 1 ? [...unique][0] : undefined
  }
  return undefined
}

const kindOf = (tool: ToolUpdate) =>
  tool.kind === 'execute'
    ? ('command' as const)
    : tool.kind === 'edit'
      ? ('file-change' as const)
      : ('other' as const)

const inputOf = (tool: ToolUpdate): string =>
  JSON.stringify(tool.rawInput ?? tool.args ?? null)

/**
 * The events for one agy tool frame, in order. `null` when the frame is not a
 * tool update at all, or its id is missing (the caller keeps it raw).
 */
export const toolEvents = (
  frame: JsonValue,
  turnId: string
): { type: string; [field: string]: unknown }[] | null => {
  const parsed = toolUpdate.safeParse(frame)
  if (!parsed.success) return null
  const tool = parsed.data
  const subject = subjectOf(tool)
  const terminal =
    tool.status === 'completed' ||
    tool.status === 'failed' ||
    tool.status === 'cancelled'
  const completed = () => {
    const changes = changesOf(tool.content)
    const output = outputText(tool.content)
    const images = [...imagesOf(tool.content), ...offloadedImagesOf(output)]
    return {
      type: 'tool.completed',
      turnId,
      toolCallId: tool.toolCallId,
      status:
        tool.status === 'completed'
          ? 'completed'
          : tool.status === 'failed'
            ? 'failed'
            : 'stopped',
      output,
      ...(subject === undefined ? {} : { subject }),
      ...(changes.length === 0 ? {} : { changes }),
      ...(images.length === 0 ? {} : { images })
    }
  }
  if (tool.sessionUpdate === 'tool_call') {
    // agy can report a quick call once, already finished.
    return [
      {
        type: 'tool.started',
        turnId,
        toolCallId: tool.toolCallId,
        name: tool.name ?? tool.title ?? 'tool',
        kind: kindOf(tool),
        input: inputOf(tool),
        ...(subject === undefined ? {} : { subject })
      },
      ...(terminal ? [completed()] : [])
    ]
  }
  if (!terminal) {
    const output = outputText(tool.content)
    return output === ''
      ? []
      : [
          {
            type: 'tool.output',
            turnId,
            toolCallId: tool.toolCallId,
            text: output
          }
        ]
  }
  return [completed()]
}
