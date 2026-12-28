// hyper-linux-skip-guard — fail a hyper-linux leg unless the Linux code ran.
//
// Usage (from the workspace root, by ci.yml's hyper-linux job):
//   node .github/scripts/hyper-linux-skip-guard.mjs <vitest-json-report>
// Reads GITHUB_WORKSPACE to find packages/hyper. Exit 0 when the run proves
// the guarded tests ran, 1 otherwise (including a report it cannot read).
//
// Fails the run unless every test in every Linux-only file passed. The
// rule for "Linux-only" is the file name: a *.test.ts under
// packages/hyper/src whose base name starts with `linux-` or ends
// `.linux.test.ts` (linux-listener and linux-process). The
// whole file is guarded, not only its Linux-gated tests: run non-root on
// Linux, nothing in these files has a reason to skip. The files come from the
// disk, not the report, so a Linux-only file that was never collected
// fails too. Add Linux-only tests to a file named this way.
// No allowlist: a guarded test that must skip on Linux gets an explicit
// exception here, by name and with the reason.
// Skips in other files are listed as a notice, not failed.
//
// Editing this file selects the hyper-linux lane (`hyper` in
// scripts/pr-checks.config.mjs).

import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

// Base name of a Linux-only test file.
const LINUX_ONLY = /^linux-[^/]*\.test\.ts$|\.linux\.test\.ts$/
const [reportPath] = process.argv.slice(2)
const env = process.env
const pkg = realpathSync(join(env.GITHUB_WORKSPACE, 'packages/hyper'))
const posix = p => p.split(sep).join('/')
const linuxOnly = p => LINUX_ONLY.test(p.split('/').pop())
const errors = []
let report
try { report = JSON.parse(readFileSync(reportPath, 'utf8')) }
catch (err) { console.log(`::error::Skip guard: cannot read ${reportPath}: ${err.message}`); process.exit(1) }
if (!Array.isArray(report.testResults) || report.testResults.length === 0) errors.push('the report has no test files')
const byFile = new Map((report.testResults ?? []).map(f => [posix(relative(pkg, realpathSync(f.name))), f.assertionResults ?? []]))
const guarded = readdirSync(join(pkg, 'src'), { recursive: true }).map(p => `src/${posix(p)}`).filter(p => p.endsWith('.test.ts') && linuxOnly(p)).sort()
if (guarded.length === 0) errors.push('no Linux-only test files found; the guard would prove nothing')
let passed = 0
for (const file of guarded) {
  const tests = byFile.get(file)
  if (tests === undefined) { errors.push(`${file} is not in the report: never collected`); continue }
  if (tests.length === 0) errors.push(`${file} reported no tests (failed to collect?)`)
  for (const t of tests) {
    if (t.status === 'passed') passed++
    else errors.push(`${file}: "${t.fullName}" is ${t.status}`)
  }
}
const elsewhere = [...byFile].flatMap(([f, ts]) => guarded.includes(f) ? [] : ts.filter(t => t.status !== 'passed' && t.status !== 'failed').map(t => `${f}: ${t.fullName}`))
if (elsewhere.length > 0) console.log(`::notice::${elsewhere.length} test(s) skipped outside the guarded files (not failed):%0A${elsewhere.join('%0A')}`)
console.log(`Guarded: ${guarded.join(', ')}. ${passed} test(s) passed.`)
for (const e of errors) console.log(`::error::Skip guard: ${e}`)
process.exit(errors.length === 0 ? 0 : 1)
