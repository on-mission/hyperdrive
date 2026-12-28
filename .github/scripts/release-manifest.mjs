// The release candidate's manifest: which six tarballs, built from which source.
//
//   node release-manifest.mjs write <dir>
//     In candidate.yml. Reads the six tarballs in <dir> and writes
//     <dir>/manifest.json with the source (PR, head SHA and tree), the run,
//     the version, and each tarball's name, file, sha256 and npm integrity.
//     Env: VERSION, HEAD_SHA, PR_NUMBER, GITHUB_REPOSITORY, GITHUB_RUN_ID,
//     GITHUB_RUN_ATTEMPT.
//
//   node release-manifest.mjs verify <dir>
//     In release.yml. Checks <dir>/manifest.json against what promotion
//     expects and every tarball against its recorded digests, then prints the
//     publish order (Keepers first, main last) as one JSON line per package.
//     Env: VERSION (from the merged commit), HEAD_SHA (the merged PR's head),
//     TREE (the merged commit's tree, which the caller has already checked
//     equals the head's tree), PR_NUMBER, CANDIDATE_RUN_ID,
//     CANDIDATE_RUN_ATTEMPT, GITHUB_REPOSITORY.
//     The version must be stable (X.Y.Z). Each tarball must hold only
//     regular files and folders under exactly package/, with no links,
//     duplicates, `..` or absolute paths. Its package.json is then read with
//     the same reader npm publish uses (pacote, from the running Node's own
//     bundled npm, as in the publish job): exact name and version, Keeper os
//     and cpu, the main package's five exact Keeper pins, and publishConfig no
//     more than { access: "public" }.
//
// Treats the tarballs as data: nothing in them is executed.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64']
const env = name => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}
const fail = message => {
  console.error(`release manifest: ${message}`)
  process.exit(1)
}

// Publish order: the five Keepers, then the main package that pins them.
const expectedPackages = version => [
  ...PLATFORMS.map(p => ({
    name: `@on-mission/hyperdrive-keeper-${p}`,
    file: `on-mission-hyperdrive-keeper-${p}-${version}.tgz`
  })),
  { name: '@on-mission/hyperdrive', file: `on-mission-hyperdrive-${version}.tgz` }
]

const digests = path => {
  const bytes = readFileSync(path)
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  }
}

const tarballsIn = dir => readdirSync(dir).filter(f => f.endsWith('.tgz')).sort()

const write = dir => {
  const version = env('VERSION')
  const expected = expectedPackages(version)
  const present = tarballsIn(dir)
  const wanted = expected.map(p => p.file).sort()
  if (JSON.stringify(present) !== JSON.stringify(wanted))
    fail(`expected exactly ${wanted.join(', ')}; found ${present.join(', ') || 'nothing'}`)
  const manifest = {
    schema: 1,
    repository: env('GITHUB_REPOSITORY'),
    pr: Number(env('PR_NUMBER')),
    headSha: env('HEAD_SHA'),
    tree: execFileSync('git', ['rev-parse', `${env('HEAD_SHA')}^{tree}`], { encoding: 'utf8' }).trim(),
    runId: Number(env('GITHUB_RUN_ID')),
    runAttempt: Number(env('GITHUB_RUN_ATTEMPT')),
    version,
    packages: expected.map(p => ({ ...p, version, ...digests(join(dir, p.file)) }))
  }
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(JSON.stringify(manifest, null, 2))
}

// npm's own modules, from the npm bundled with the running Node (the publish
// job runs the same Node).
const npmRequire = () => {
  const npmDir = process.env.NPM_DIR ??
    (process.platform === 'win32'
      ? join(dirname(process.execPath), 'node_modules', 'npm')
      : join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm'))
  return createRequire(join(npmDir, 'package.json'))
}

// Only regular files and folders, each under exactly package/, each once.
const checkLayout = async (tar, path) => {
  const seen = new Set()
  const problems = []
  await tar.t({
    file: path,
    strict: true,
    onReadEntry: entry => {
      const raw = entry.path
      const name = raw.replace(/\/$/, '')
      const parts = name.split('/')
      if (entry.type !== 'File' && entry.type !== 'Directory') problems.push(`${raw} is a ${entry.type}`)
      else if (parts[0] !== 'package' || raw.includes('\\') || raw.startsWith('/') ||
        parts.some(part => part === '' || part === '.' || part === '..'))
        problems.push(`${raw} is not a plain path under package/`)
      else if (seen.has(name)) problems.push(`${raw} appears twice`)
      seen.add(name)
      entry.resume()
    }
  })
  if (!seen.has('package/package.json')) problems.push('no package/package.json')
  if (problems.length) fail(`${path}: ${problems.join('; ')}`)
}

// The manifest npm publish sends, read the way npm publish reads it.
const embedded = async (pacote, path, cache) => {
  try {
    return await pacote.manifest(`file:${resolve(path)}`, { cache, fullmetadata: true, fullReadJson: true })
  } catch (error) {
    fail(`${path}: npm cannot read its manifest (${error.message})`)
  }
}

const KEEPER_OS_CPU = {
  'darwin-arm64': ['darwin', 'arm64'],
  'darwin-x64': ['darwin', 'x64'],
  'linux-x64': ['linux', 'x64'],
  'linux-arm64': ['linux', 'arm64'],
  'win32-x64': ['win32', 'x64']
}

const checkEmbedded = (pkg, path, name, version) => {
  if (pkg.name !== name) fail(`${path} declares ${pkg.name}, expected ${name}`)
  if (pkg.version !== version) fail(`${path} declares version ${pkg.version}, expected ${version}`)
  if (pkg.publishConfig !== undefined &&
    JSON.stringify(pkg.publishConfig) !== JSON.stringify({ access: 'public' }))
    fail(`${path}: publishConfig must be absent or exactly {"access":"public"}, got ${JSON.stringify(pkg.publishConfig)}`)
  const platform = name.startsWith('@on-mission/hyperdrive-keeper-') ? name.slice('@on-mission/hyperdrive-keeper-'.length) : undefined
  if (platform !== undefined) {
    const [os, cpu] = KEEPER_OS_CPU[platform]
    if (JSON.stringify(pkg.os) !== JSON.stringify([os]) || JSON.stringify(pkg.cpu) !== JSON.stringify([cpu]))
      fail(`${path}: os/cpu are ${JSON.stringify(pkg.os)}/${JSON.stringify(pkg.cpu)}, expected ["${os}"]/["${cpu}"]`)
  } else {
    const pins = pkg.optionalDependencies ?? {}
    const want = Object.fromEntries(PLATFORMS.map(p => [`@on-mission/hyperdrive-keeper-${p}`, version]))
    const sorted = o => JSON.stringify(Object.fromEntries(Object.entries(o).sort()))
    if (sorted(pins) !== sorted(want))
      fail(`${path}: optionalDependencies must pin exactly the five Keepers at ${version}, got ${JSON.stringify(pins)}`)
  }
}

const verify = async dir => {
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  } catch (error) {
    fail(`manifest.json is missing or not JSON (${error.message})`)
  }
  const checks = [
    ['schema', manifest.schema, 1],
    ['repository', manifest.repository, env('GITHUB_REPOSITORY')],
    ['pr', manifest.pr, Number(env('PR_NUMBER'))],
    ['headSha', manifest.headSha, env('HEAD_SHA')],
    ['tree', manifest.tree, env('TREE')],
    ['runId', manifest.runId, Number(env('CANDIDATE_RUN_ID'))],
    ['runAttempt', manifest.runAttempt, Number(env('CANDIDATE_RUN_ATTEMPT'))],
    ['version', manifest.version, env('VERSION')]
  ]
  for (const [field, actual, wanted] of checks)
    if (actual !== wanted) fail(`${field} is ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`)
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(manifest.version))
    fail(`version ${manifest.version} is not a stable X.Y.Z release`)

  const npm = npmRequire()
  const tar = npm('tar')
  const pacote = npm('pacote')
  const cache = mkdtempSync(join(tmpdir(), 'release-verify-'))

  const expected = expectedPackages(manifest.version)
  if (!Array.isArray(manifest.packages) || manifest.packages.length !== expected.length)
    fail(`expected ${expected.length} packages in the manifest`)
  const present = tarballsIn(dir)
  if (JSON.stringify(present) !== JSON.stringify(expected.map(p => p.file).sort()))
    fail(`the candidate holds ${present.join(', ')}, not exactly the six expected tarballs`)
  for (const [i, want] of expected.entries()) {
    const got = manifest.packages[i]
    if (got.name !== want.name || got.file !== want.file || got.version !== manifest.version)
      fail(`package ${i} is ${got.name} ${got.file} ${got.version}, expected ${want.name} ${want.file} ${manifest.version}`)
    const actual = digests(join(dir, want.file))
    if (actual.sha256 !== got.sha256 || actual.integrity !== got.integrity)
      fail(`${want.file} does not match its recorded digests`)
    const path = join(dir, want.file)
    await checkLayout(tar, path)
    checkEmbedded(await embedded(pacote, path, cache), path, want.name, manifest.version)
  }
  rmSync(cache, { recursive: true, force: true })
  for (const p of manifest.packages)
    console.log(JSON.stringify({ name: p.name, version: p.version, file: p.file, integrity: p.integrity }))
}

const [command, dir] = process.argv.slice(2)
if (command === 'write' && dir) write(dir)
else if (command === 'verify' && dir) await verify(dir)
else {
  console.error('usage: node release-manifest.mjs write|verify <dir>')
  process.exit(2)
}
