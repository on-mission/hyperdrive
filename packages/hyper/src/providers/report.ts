import { tryit } from 'radash'
import type { Diagnostic } from '../manager/public.js'

/** Where a provider's service code sends a line about itself. */
export type ReportLine = (line: string) => void

/** What a provider with no report function does: Hyper never prints. */
export const silent: ReportLine = () => undefined

/**
 * A provider's link to the consumer's report function, which `configure`
 * hands over after the provider was made. Silent until then. Never throws:
 * a report is an observer.
 */
export const providerReport = (provider: string) => {
  const current: { report?: (diagnostic: Diagnostic) => void } = {}
  return {
    use(report: (diagnostic: Diagnostic) => void): void {
      current.report = report
    },
    line: ((message: string) => {
      tryit(() => current.report?.({ message, provider }))()
    }) satisfies ReportLine
  }
}
