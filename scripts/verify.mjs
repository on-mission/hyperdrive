import { spawnSync } from 'node:child_process'
import {
  accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const { values: flags } = parseArgs({
  options: { fast: { type: 'boolean' }, linux: { type: 'boolean' }, report: { type: 'string' } }
})
const reportPath = flags.report === undefined ? undefined : resolve(flags.report)
const workspace = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const liveGate = /(?:^|_)(?:LIVE|PROBE)(?:_|$)|^HYPER_(?:STANDARD_|KEEPER_(?:TEST_)?BINARY$)/i
const filteredEnvironment = Object.keys(process.env).filter(name => liveGate.test(name)).sort()
const env = { ...process.env }
for (const name of filteredEnvironment) delete env[name]
env.TURBO_FORCE = 'true'
const pnpm = (...args) => {
  if (!env.npm_execpath) throw new Error('Run this command with pnpm run verify.')
  command(process.execPath, [env.npm_execpath, ...args])
}
const command = (executable, args, { cwd = root, localEnv = env, capture = false, echo = false } = {}) => {
  const result = spawnSync(executable, args, {
    cwd,
    env: localEnv,
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
    maxBuffer: 8 * 1024 * 1024
  })
  if (echo) {
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
  }
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${executable} ${args.join(' ')} exited ${result.status ?? result.signal}${capture && !echo && result.stderr ? `: ${result.stderr.trim()}` : ''}`)
  }
  return capture ? result.stdout.trim() : undefined
}
const capture = (executable, ...args) => command(executable, args, { capture: true })
const summary = {
  platform: `${process.platform}-${process.arch}`,
  node: process.version,
  pnpm: null,
  rustc: null,
  sha: null,
  dirty: null,
  filteredEnvironment,
  steps: [],
  tests: {}
}
const step = (name, run, skip = false) => {
  const entry = { name, status: skip ? 'skipped' : 'pending' }
  summary.steps.push(entry)
  if (skip) return
  console.log(`\n── ${name}`)
  try {
    run()
    entry.status = 'passed'
  } catch (error) {
    entry.status = 'failed'
    entry.error = error.message
    throw error
  }
}
const keeper = join(root, 'keeper', 'target', 'release',
  process.platform === 'win32' ? 'hyper-keeper.exe' : 'hyper-keeper')
const cargo = env.CARGO ?? 'cargo'
const manifestPath = 'keeper/Cargo.toml'
const scratch = mkdtempSync(join(tmpdir(), 'hyper-verify-'))
const hyper = join(root, 'packages', 'hyper')

const testProject = (name, cwd, output, { file, localEnv = env } = {}) => {
  const vitest = createRequire(join(cwd, 'package.json')).resolve('vitest/vitest.mjs')
  let failure
  try {
    command(process.execPath, [
      vitest, 'run', ...(file ? [file] : []), '--reporter=default',
      '--reporter=json', `--outputFile.json=${output}`
    ], { cwd, localEnv })
  } catch (error) {
    failure = error
  }
  let result
  try {
    result = JSON.parse(readFileSync(output, 'utf8'))
  } catch (error) {
    throw failure ?? error
  }
  const counts = {
    passed: result?.numPassedTests,
    failed: result?.numFailedTests,
    skipped: result?.numPendingTests
  }
  if (!Object.values(counts).every(count => Number.isSafeInteger(count) && count >= 0)) {
    throw new Error(`${name} produced invalid Vitest counts.`)
  }
  if (!file) summary.tests[name] = counts
  if (counts.passed + counts.failed === 0) throw new Error(`${name} ran zero tests.`)
  return { counts, failure }
}

const checkTests = (name, cwd, output) => {
  const { counts, failure } = testProject(name, cwd, output)
  if (failure) throw failure
  if (counts.failed > 0) throw new Error(`${name} reported ${counts.failed} failed tests.`)
}

const keeperTests = () => {
  const output = command(cargo, [
    'test', '--color', 'never', '--locked', '--manifest-path', manifestPath,
    '--target-dir', 'keeper/target'
  ], { capture: true, echo: true })
  const counts = { passed: 0, failed: 0, skipped: 0 }
  for (const [, passed, failed, ignored] of output.matchAll(
    /^test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored/gm
  )) {
    counts.passed += Number(passed)
    counts.failed += Number(failed)
    counts.skipped += Number(ignored)
  }
  summary.tests.keeper = counts
  if (counts.failed > 0) throw new Error(`Keeper reported ${counts.failed} failed tests.`)
  if (counts.passed === 0) throw new Error('Keeper ran zero passing tests.')
}

const mutations = () => {
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_')))
  const git = (cwd, ...args) => command('git', args, { cwd, localEnv: gitEnv, capture: true })
  const sourceStatus = cwd => git(cwd, 'status', '--porcelain', '--untracked-files=all', '--', 'packages/hyper/src')
  if (git(root, 'status', '--porcelain', '--untracked-files=no') || sourceStatus(root)) {
    throw new Error('Run --linux mutations from a committed checkout with no untracked Hyper source.')
  }
  if (git(root, 'rev-parse', 'HEAD') !== summary.sha) {
    throw new Error('HEAD changed after the baseline tests started.')
  }

  const checkout = join(scratch, 'mutations')
  // Terminal interrupts reach the foreground child too. Let its failure
  // unwind these finally blocks before restoring the parent's signal behavior.
  const unwindThroughChild = () => {}
  process.on('SIGINT', unwindThroughChild)
  process.on('SIGTERM', unwindThroughChild)
  try {
    // Only the copy has its source patched, even if the verifier is interrupted.
    git(root, 'clone', '--quiet', '--shared', '--no-checkout', '--template=', '--', root, checkout)
    git(checkout, '-c', 'core.hooksPath=/dev/null', 'checkout', '--detach', '--quiet', summary.sha)
    pnpm('--dir', checkout, 'install', '--frozen-lockfile', '--offline')

    const mutationHyper = join(checkout, 'packages', 'hyper')
    const directory = join(mutationHyper, 'test-mutations')
    const { mutations: manifest } = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
    if (!manifest.length) throw new Error('No mutations configured.')
    const baseline = JSON.parse(readFileSync(join(scratch, 'hyper.json'), 'utf8'))
    for (const { patch, test, expect, env: overrides } of manifest) {
      if (!baseline.testResults.some(result => result.name === join(hyper, test) && result.status === 'passed' &&
        result.assertionResults.some(assertion => assertion.status === 'passed'))) {
        throw new Error(`Missing passing baseline for ${test}.`)
      }
      const patchPath = join(directory, patch)
      git(checkout, 'apply', '--', patchPath)
      const output = join(scratch, 'mutation.json')
      try {
        rmSync(output, { force: true })
        const { counts, failure } = testProject(patch, mutationHyper, output, {
          file: test, localEnv: { ...env, ...overrides }
        })
        const actual = failure && counts.failed > 0 ? 0 : !failure && counts.failed === 0 ? 1 : null
        if (actual !== expect) throw new Error(`${patch} returned ${actual ?? 'an invalid result'}, expected ${expect}.`)
        console.log(`${patch}: ${actual === 0 ? 'caught' : 'control passed'}`)
      } finally {
        git(checkout, 'apply', '-R', '--', patchPath)
        if (sourceStatus(checkout)) throw new Error(`Source restoration failed after ${patch}.`)
      }
    }
  } finally {
    try {
      rmSync(checkout, { recursive: true, force: true })
    } finally {
      process.off('SIGINT', unwindThroughChild)
      process.off('SIGTERM', unwindThroughChild)
    }
  }
}

try {
  step('Environment', () => {
    summary.sha = capture('git', 'rev-parse', 'HEAD')
    summary.dirty = Boolean(capture('git', 'status', '--porcelain'))
    if (!env.npm_execpath) throw new Error('Run this command with pnpm run verify.')
    summary.pnpm = capture(process.execPath, env.npm_execpath, '--version')
    if (`pnpm@${summary.pnpm}` !== workspace.packageManager) {
      throw new Error(`Use ${workspace.packageManager}, found pnpm@${summary.pnpm}.`)
    }
    if (!flags.fast) summary.rustc = capture('rustc', '--version')
    if (flags.linux) {
      if (process.platform !== 'linux' || process.getuid() === 0) {
        throw new Error('--linux requires a non-root Linux user.')
      }
      capture('ps', '-o', 'pid=', '-p', String(process.pid))
    }
  })
  step('Frozen lockfile', () => pnpm('install', '--lockfile-only', '--frozen-lockfile', '--ignore-scripts', '--offline'))
  step('Biome lint', () => pnpm('run', 'lint'))
  step('Type-check', () => pnpm('run', 'type-check'))
  step('Keeper tests', keeperTests, flags.fast)
  step('Release Keeper', () => command(cargo, ['build', '--locked', '--release', '--manifest-path', manifestPath, '--target-dir', 'keeper/target']), flags.fast)
  step('Workspace build', () => pnpm('run', 'build'))
  step('Keeper binary', () => {
    accessSync(keeper, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    env.HYPER_KEEPER_TEST_BINARY = keeper
  })
  step('Hyper tests', () => checkTests('hyper', hyper, join(scratch, 'hyper.json')))
  step('CLI tests', () => checkTests('cli', join(root, 'apps', 'hyper-cli'), join(scratch, 'cli.json')))
  if (flags.linux) {
    step('Linux skip guard', () => command(process.execPath, [
      '.github/scripts/hyper-linux-skip-guard.mjs', join(scratch, 'hyper.json')
    ], { localEnv: { ...env, GITHUB_WORKSPACE: root } }))
    step('Linux mutation manifest', mutations)
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  summary.passed = process.exitCode !== 1
  console.log(`\nVerify ${summary.passed ? 'PASSED' : 'FAILED'} on ${summary.platform} at ${summary.sha} (dirty: ${summary.dirty})`)
  console.log(`Node ${summary.node}, pnpm ${summary.pnpm}, Rust ${summary.rustc ?? 'not checked'}`)
  console.log(`Filtered environment: ${filteredEnvironment.join(', ') || 'none'}`)
  for (const { name, status } of summary.steps) console.log(`  ${name}: ${status}`)
  for (const [name, counts] of Object.entries(summary.tests)) {
    console.log(`  ${name}: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`)
  }
  try {
    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true })
      writeFileSync(reportPath, `${JSON.stringify(summary, null, 2)}\n`)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
