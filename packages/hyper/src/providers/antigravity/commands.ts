/**
 * agy's rule for a prompt that runs one of its commands or skills, as seen
 * in agy 1.6.4. Only the first text block is read; a command in a later
 * block is plain words. A skill runs when the block begins with `/name`,
 * after spaces. A command such as `/plan` also runs later in the text, as a
 * word of its own: after a space or a line break, and followed by one or by
 * the end. Inside a path (`docs/plan`), followed by punctuation (`/plan.`)
 * or in brackets (`(/plan)`), it does not. The text alone cannot say whether
 * a name is one agy lists, so any such word counts: letters, digits, `_`
 * and `-`, as agy's names are.
 */
export const antigravityStartsCommand = (text: string): boolean =>
  /(?:^|\s)\/[\w-]+(?=\s|$)/u.test(text)
