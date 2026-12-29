// Read libtest's suite summaries, independently of Cargo's exit status.
export const keeperTestResults = output => {
  const counts = { passed: 0, failed: 0, skipped: 0 }
  let failedSuite = false
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('test result:')) continue
    const match = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored(?:;|$)/.exec(line)
    if (!match) throw new Error(`Unrecognized Keeper test result: ${line}`)
    const [, status, passed, failed, ignored] = match
    counts.passed += Number(passed)
    counts.failed += Number(failed)
    counts.skipped += Number(ignored)
    failedSuite ||= status === 'FAILED'
  }
  const error = counts.failed > 0
    ? `Keeper reported ${counts.failed} failed tests.`
    : failedSuite
      ? 'Keeper reported a failed suite.'
      : counts.passed === 0
        ? 'Keeper ran zero passing tests.'
        : null
  return { counts, error }
}
