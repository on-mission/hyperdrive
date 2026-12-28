/** Tool bodies a client cannot reconstruct from other fields. */

const escapeChar = (char: string): string => {
  switch (char) {
    case '\\':
      return '\\\\'
    case '"':
      return '\\"'
    case '\u0007':
      return '\\a'
    case '\b':
      return '\\b'
    case '\t':
      return '\\t'
    case '\n':
      return '\\n'
    case '\v':
      return '\\v'
    case '\f':
      return '\\f'
    case '\r':
      return '\\r'
    default: {
      const code = char.codePointAt(0) ?? 0
      if (code < 0x20 || code === 0x7f) {
        return `\\${code.toString(8).padStart(3, '0')}`
      }
      return char
    }
  }
}

/**
 * A path a mapper writes into a `diff --git`, `---`, or `+++` header.
 * Always wrapped in double quotes. `"` and `\` are backslash-escaped.
 * Bell, backspace, tab, newline, vertical tab, form feed, and carriage
 * return use git's named escapes. Every other control, and DEL, is a
 * three-digit octal byte. A copied vendor header is not passed through here.
 */
const quotePath = (path: string): string =>
  `"${[...path].map(escapeChar).join('')}"`

/** The diff to store, or null when a NUL means it is not text. */
const store = (diff: string): string | null =>
  diff.includes('\0') ? null : diff

const base64Text = /^[A-Za-z0-9+/]*={0,2}$/u

/** A canonical base64 body has complete quanta and zero unused bits. */
const isCanonical = (data: string): boolean => {
  if (data.length % 4 !== 0 || !base64Text.test(data)) return false
  if (data.endsWith('==')) return /[AQgw]==$/u.test(data)
  if (data.endsWith('=')) return /[AEIMQUYcgkosw048]=$/u.test(data)
  return true
}

export const Patch = { quotePath, store } as const
export const ImageBody = { isCanonical } as const
