/** Every kind of Grok assistant message Hyper numbers. */
const grokMessageKinds = ['text', 'reasoning'] as const

/** The kind of a Grok assistant message Hyper numbers. */
export type GrokMessageKind = (typeof grokMessageKinds)[number]

/**
 * The item id of one text or reasoning message: the prompt, the kind, and
 * the message's position among that prompt's messages of the kind.
 */
export type GrokMessageItemId<Kind extends GrokMessageKind = GrokMessageKind> =
  `${string}:${Kind}:${number}`

/** The item id of an assistant text message. */
export type GrokTextItemId = GrokMessageItemId<'text'>

/** The parts of a Hyper-minted text or reasoning item id. */
export type ParsedGrokMessageItemId = {
  kind: GrokMessageKind
  promptId: string
  index: number
}

const isGrokMessageKind = (
  value: string | undefined
): value is GrokMessageKind => grokMessageKinds.some(kind => kind === value)

const itemIdPattern = new RegExp(
  `^(.*):(${grokMessageKinds.join('|')}):(\\d+)$`,
  'su'
)

const parse = (raw: string): ParsedGrokMessageItemId | null => {
  const match = itemIdPattern.exec(raw)
  const promptId = match?.[1]
  const kind = match?.[2]
  const index = match?.[3]
  if (promptId === undefined || index === undefined) return null
  if (!isGrokMessageKind(kind)) return null
  return { kind, promptId, index: Number(index) }
}

export const GrokMessageItemId = {
  create: <Kind extends GrokMessageKind>(
    promptId: string,
    kind: Kind,
    index: number
  ): GrokMessageItemId<Kind> => `${promptId}:${kind}:${index}`,

  parse,

  /** An item id Hyper minted for an assistant text message. */
  isText: (raw: string): raw is GrokTextItemId => parse(raw)?.kind === 'text'
}
