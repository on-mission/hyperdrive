import type {
  AskedQuestion,
  QuestionAnswer,
  QuestionAnswers,
  QuestionAsked
} from './schema.js'

/**
 * What an `answer` command carries for a question: the answers keyed by
 * question id and the same answers as one text (`answersText`), or
 * `declined`, no answer is coming. A provider sends the harness its own
 * answer shape built from `answers`, or `text` when the harness is answered
 * by a message; a decline is the harness's own way of saying no.
 */
export type QuestionReply =
  | { readonly answers: QuestionAnswers; readonly text: string }
  | { readonly declined: true }

/** One question's answer as text: its options, then its typed text. */
export const answerParts = (answer: QuestionAnswer): string[] => [
  ...(answer.options ?? []),
  ...(answer.text === undefined ? [] : [answer.text])
]

/**
 * The answers as one readable text, in the ask's order. One question: the
 * answer alone. Several: each answered question's text, then its answer.
 */
export const answersText = (
  questions: readonly AskedQuestion[],
  answers: QuestionAnswers
): string => {
  const answered = questions.flatMap(question => {
    const answer = answers[question.id]
    return answer === undefined
      ? []
      : [{ question, text: answerParts(answer).join(', ') }]
  })
  if (questions.length === 1) return answered[0]?.text ?? ''
  return answered
    .map(({ question, text }) => `${question.text}\n${text}`)
    .join('\n\n')
}

/** Why the answers don't fit the ask, or undefined when they do. */
export const answersRefusal = (
  questions: readonly AskedQuestion[],
  answers: QuestionAnswers
): string | undefined => {
  const ids = Object.keys(answers)
  if (ids.length === 0) return 'Give an answer to at least one question.'
  for (const id of ids) {
    const question = questions.find(item => item.id === id)
    const answer = answers[id]
    if (question === undefined || answer === undefined)
      return `This ask has no question "${id}".`
    if (answer.text !== undefined && !question.allowsText)
      return `Question "${id}" takes no typed answer.`
    if (answer.text === '') return `The answer to question "${id}" is empty.`
    const options = answer.options ?? []
    if (options.length > 1 && !question.multiSelect)
      return `Question "${id}" takes one option.`
    const unknown = options.find(
      label => !question.options.some(option => option.label === label)
    )
    if (unknown !== undefined)
      return `Question "${id}" has no option "${unknown}".`
  }
  return undefined
}

/** A `question` event as a provider builds it, before Hyper adds the envelope. */
export type AskEvent = Pick<
  QuestionAsked,
  'type' | 'questionId' | 'questions' | 'request'
> & { turnId?: string }

/**
 * A question event saved by an older build, `{ text, options? }`, as one
 * question (id "1") that takes a typed answer and has no original request.
 * Its other fields are kept; an event already in the current shape is
 * returned as it is.
 */
export const currentAsk = <Saved extends Record<string, unknown>>(
  saved: Saved
): Saved => {
  if (Object.hasOwn(saved, 'questions')) return saved
  const { text, options, ...rest } = saved
  return {
    ...rest,
    questions: [
      {
        id: '1',
        text: typeof text === 'string' ? text : '',
        options: (Array.isArray(options) ? options : [])
          .filter((label): label is string => typeof label === 'string')
          .map(label => ({ label })),
        multiSelect: false,
        allowsText: true
      }
    ],
    request: null
  } as unknown as Saved
}
