export const writeGrokDiagnostic = (detail: string): void => {
  process.stderr.write(`${`hyper grok: diagnostic: ${detail}`}\n`)
}
