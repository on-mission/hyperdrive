/**
 * The name Grok gives an MCP tool call: `<server>__<tool>`. Hyper shows it
 * as `<server>/<tool>`. A name without both halves is shown as Grok sent it.
 */
export type GrokMcpToolName = `${string}__${string}`

export type ParsedGrokMcpToolName =
  | { kind: 'qualified'; server: string; tool: string }
  | { kind: 'bare'; tool: string }

const separator = '__'

export const GrokMcpToolName = {
  /** Splits at the first `__`; an empty server or tool leaves it bare. */
  parse: (raw: string): ParsedGrokMcpToolName => {
    const splitAt = raw.indexOf(separator)
    if (splitAt <= 0) return { kind: 'bare', tool: raw }
    const tool = raw.slice(splitAt + separator.length)
    if (tool.length === 0) return { kind: 'bare', tool: raw }
    return { kind: 'qualified', server: raw.slice(0, splitAt), tool }
  },
  displayName: (parsed: ParsedGrokMcpToolName): string => {
    switch (parsed.kind) {
      case 'qualified':
        return `${parsed.server}/${parsed.tool}`
      case 'bare':
        return parsed.tool
    }
  }
}
