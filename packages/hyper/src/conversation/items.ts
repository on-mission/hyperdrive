import { z } from 'zod'
import { identifierSchema } from '../events/id.js'
import { jsonObjectSchema, jsonValueSchema } from '../events/json.js'
import {
  approvalOutcomeSchema,
  approvalRequestedSchema,
  imageRefSchema,
  type LogEntry,
  messageSentBySchema,
  questionAnswersSchema,
  questionSchema
} from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'

const submissionSchema = z.union([
  /** A question's answers, and the text Hyper derived from them. */
  z.object({ answers: questionAnswersSchema, text: z.string() }),
  z.object({
    choiceId: z.string(),
    note: z.string().optional(),
    content: jsonObjectSchema.optional()
  }),
  z.object({ response: jsonValueSchema })
])
const fields = { id: identifierSchema, turnId: TurnId.schema.nullable() }
export const conversationItemSchema = z.discriminatedUnion('kind', [
  z.object({
    ...fields,
    kind: z.literal('message'),
    text: z.string(),
    images: z.array(imageRefSchema).optional(),
    /** The consumer's data, as sent. */
    metadata: jsonObjectSchema.optional(),
    /** The message's role, when it is not 'user'. */
    role: z.enum(['system', 'assistant']).optional(),
    /** Present when the harness reports a message this Hyper did not send. */
    sentBy: messageSentBySchema.optional()
  }),
  z.object({
    ...fields,
    kind: z.literal('answer'),
    text: z.string(),
    label: z.string().optional()
  }),
  z.object({
    ...fields,
    kind: z.literal('question'),
    question: questionSchema.pick({
      questionId: true,
      questions: true,
      request: true
    })
  }),
  z.object({
    ...fields,
    kind: z.literal('approval'),
    request: z.object(approvalRequestedSchema.shape).pick({
      approvalId: true,
      subject: true,
      choices: true,
      reason: true,
      request: true
    })
  }),
  z.object({
    ...fields,
    kind: z.literal('decision'),
    /** The request entry id, or null if the request is missing from history. */
    of: identifierSchema.nullable(),
    outcome: z.union([approvalOutcomeSchema, z.literal('answered')]),
    submitted: submissionSchema.optional(),
    /** The consumer's data from the send that answered the question. */
    metadata: jsonObjectSchema.optional()
  }),
  z.object({
    ...fields,
    kind: z.literal('compaction'),
    summary: z.string(),
    collapsedTurnIds: z.array(TurnId.schema)
  })
])
/**
 * One item of a conversation as `readConversation()` returns it.
 *
 * @useDeclaredType
 */
export type ConversationItem = z.infer<typeof conversationItemSchema>

/** Saved entry types that produce each kind of conversation item. */
export const itemSources = {
  message: 'message.user',
  answer: 'text.completed',
  question: 'question',
  approval: 'approval.requested',
  decision: ['question.answered', 'approval.resolved'],
  compaction: 'session.compacted'
} as const satisfies Record<
  ConversationItem['kind'],
  LogEntry['type'] | readonly LogEntry['type'][]
>

export type Submission = z.infer<typeof submissionSchema>
export type Request = { id: string; response?: z.infer<typeof jsonValueSchema> }

/** Classify every saved entry; excluded details remain available through read(). */
export const itemOf = (
  entry: LogEntry,
  requests: ReadonlyMap<string, Request>
): ConversationItem | undefined => {
  const fields = { id: entry.id, turnId: null }
  switch (entry.type) {
    case itemSources.message:
      return {
        ...fields,
        kind: 'message',
        text: entry.text,
        ...(entry.images === undefined ? {} : { images: entry.images }),
        ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }),
        ...(entry.kind === undefined ? {} : { role: entry.kind }),
        ...(entry.sentBy === undefined ? {} : { sentBy: entry.sentBy })
      }
    case itemSources.answer:
      return entry.helperId !== undefined
        ? undefined
        : {
            ...fields,
            kind: 'answer',
            text: entry.text,
            ...(entry.label === undefined ? {} : { label: entry.label })
          }
    case itemSources.question:
      return {
        ...fields,
        kind: 'question',
        question: {
          questionId: entry.questionId,
          questions: entry.questions,
          request: entry.request
        }
      }
    case itemSources.decision[0]: {
      const request = requests.get(`question/${entry.questionId}`)
      return {
        ...fields,
        kind: 'decision',
        of: request?.id ?? null,
        outcome: entry.outcome ?? 'answered',
        submitted: { answers: entry.answers, text: entry.text },
        ...(entry.metadata === undefined ? {} : { metadata: entry.metadata })
      }
    }
    case itemSources.approval:
      return {
        ...fields,
        kind: 'approval',
        request: {
          approvalId: entry.approvalId,
          subject: entry.subject,
          choices: entry.choices,
          ...(entry.reason === undefined ? {} : { reason: entry.reason }),
          ...(entry.request === undefined ? {} : { request: entry.request })
        }
      }
    case itemSources.decision[1]: {
      const request = requests.get(`approval/${entry.approvalId}`)
      let submitted: Submission | undefined
      switch (entry.outcome) {
        case 'approved':
          submitted = {
            choiceId: entry.choiceId,
            ...(entry.content === undefined ? {} : { content: entry.content })
          }
          break
        case 'declined':
          submitted = {
            choiceId: entry.choiceId,
            ...(entry.note === undefined ? {} : { note: entry.note })
          }
          break
        case 'cancelled':
          if (entry.by === 'choice' && entry.choiceId !== undefined)
            submitted = { choiceId: entry.choiceId }
          break
        case 'unknown':
          if (entry.choiceId !== undefined)
            submitted = { choiceId: entry.choiceId }
          else if (entry.responseGiven && request?.response !== undefined)
            submitted = { response: request.response }
          break
        case 'responded':
          if (request?.response !== undefined)
            submitted = { response: request.response }
          break
        case 'disconnected':
        case 'withdrawn':
          break
        default: {
          const unhandled: never = entry
          return unhandled
        }
      }
      return {
        ...fields,
        kind: 'decision',
        of: request?.id ?? null,
        outcome: entry.outcome,
        ...(submitted === undefined ? {} : { submitted })
      }
    }
    case itemSources.compaction:
      return {
        ...fields,
        kind: 'compaction',
        summary: entry.summary,
        collapsedTurnIds: entry.collapsedTurnIds
      }
    case 'turn.started':
    case 'turn.confirmed':
    case 'turn.completed':
    case 'session.started':
    case 'session.forked':
    case 'session.restored':
    case 'session.rebound':
    case 'session.switched':
    case 'command':
    case 'raw':
    case 'message.queued':
    case 'message.resolved':
    case 'message.handover':
    case 'message.held':
    case 'message.released':
    case 'text.delta':
    case 'reasoning.delta':
    case 'reasoning.completed':
    case 'tool.started':
    case 'tool.output':
    case 'tool.completed':
    case 'helper.started':
    case 'helper.completed':
    case 'compaction.started':
    case 'compaction.finished':
    case 'session.handoff':
    case 'session.selection':
    case 'session.state':
    case 'plan':
    case 'error':
    case 'notice':
    case 'diagnostic.unmapped':
    case 'usage':
    case 'turn.diff':
    case 'goal.updated':
    case 'goal.cleared':
    case 'limits':
    case 'work.changed':
    case 'work.ended':
      return undefined
  }
  const unhandled: never = entry
  return unhandled
}
