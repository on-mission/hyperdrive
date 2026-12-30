import type { JsonObject } from './json.js'
import type { ImageInput } from './outgoing-text.js'
import type { MessageRole, QuestionAnswer } from './schema.js'

/** What a send takes. */
export type SendInput = {
  sessionId: string
  prompt: string
  images?: readonly ImageInput[]
  commandId?: string
  /** Opaque consumer data, recorded and returned with the message. */
  metadata?: JsonObject
  /** The message's role, as models know it. Default 'user'. */
  role?: MessageRole
  /**
   * Absent or true: the message is queued. It starts a turn at once when none
   * is running, and otherwise waits for the running turn to end; it never
   * steers. False: act now, answering the open question, steering the
   * running turn, or starting one.
   */
  queue?: boolean
}

/** A send under the keys the store and the queue use. */
export type StoredSend = Omit<SendInput, 'prompt' | 'role'> & {
  text: string
  kind?: MessageRole
}

export const storedSendOf = ({
  prompt,
  role,
  ...rest
}: SendInput): StoredSend => ({
  ...rest,
  text: prompt,
  ...(role === undefined ? {} : { kind: role })
})

/** What `answerQuestion()` takes: answers to one open ask. */
export type AnswerQuestionInput = {
  sessionId: string
  /** The ask's `questionId`, from its `question` event. */
  questionId: string
  /**
   * Keyed by `AskedQuestion.id`. `options` are labels of that question's
   * options, several only when it is `multiSelect`; `text` only when it
   * `allowsText`. A question left out is unanswered.
   */
  answers: Readonly<Record<string, QuestionAnswer>>
  /** Opaque consumer data, recorded on `question.answered`. */
  metadata?: JsonObject
  commandId?: string
}

/** What `declineQuestion()` takes: an open ask that no answer is coming for. */
export type DeclineQuestionInput = {
  sessionId: string
  /** The ask's `questionId`, from its `question` event. */
  questionId: string
  /** Opaque consumer data, recorded on `question.answered`. */
  metadata?: JsonObject
  commandId?: string
}
