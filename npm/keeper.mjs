// Builds the Keeper's npm platform packages from the templates in npm/.
//
//   node npm/keeper.mjs build <platform-arch>
//     Builds the release binary with portable source paths.
//
//   node npm/keeper.mjs notices
//     Writes THIRD-PARTY-NOTICES.md into each npm/keeper-<platform-arch>: the
//     Rust crates linked into that platform's Keeper (keeper/Cargo.lock, normal
//     dependencies for its target), the Rust standard library, and on Linux the
//     statically linked musl, each with its licence texts. Run it again
//     whenever keeper/Cargo.lock or the Rust toolchain changes.
//
//   node npm/keeper.mjs assemble <platform-arch> <keeper binary> <out dir>
//     Copies npm/keeper-<platform-arch> to <out dir> and adds the binary as
//     bin/hyper-keeper (bin/hyper-keeper.exe on win32) and LICENSE, ready for
//     `npm pack`. The template's version must equal @on-mission/hyperdrive's, and
//     @on-mission/hyperdrive must pin that version in its optionalDependencies.
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const npmDir = dirname(fileURLToPath(import.meta.url))
const root = dirname(npmDir)
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

// The Rust target each platform package is built for.
const targets = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'win32-x64': 'x86_64-pc-windows-msvc'
}

const build = platform => {
  if (!Object.hasOwn(targets, platform))
    throw new Error(`Unknown Keeper platform: ${platform}`)

  const target = targets[platform]
  const cargoHome = resolve(root, process.env.CARGO_HOME ?? join(homedir(), '.cargo'))
  const flags = [
    `--remap-path-prefix=${realpathSync(root)}=/hyperdrive`,
    `--remap-path-prefix=${cargoHome}=/cargo`
  ]
  if (existsSync(cargoHome) && realpathSync(cargoHome) !== cargoHome)
    flags.push(`--remap-path-prefix=${realpathSync(cargoHome)}=/cargo`)

  // Cargo merges these flags with .cargo/config.toml's target flags, including
  // the Windows static CRT. The global environment overrides bypass that merge.
  const env = { ...process.env }
  delete env.CARGO_ENCODED_RUSTFLAGS
  delete env.RUSTFLAGS
  execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--manifest-path',
      'keeper/Cargo.toml',
      '--target',
      target,
      '--config',
      `target.${target}.rustflags=${JSON.stringify(flags)}`
    ],
    { cwd: root, env, stdio: 'inherit' }
  )
}

// The musl that Rust's *-unknown-linux-musl targets bundle and link
// statically (rust-lang/rust src/ci/docker/scripts/musl.sh: musl 1.2.5 in
// Rust 1.100). Its COPYRIGHT is npm/licenses/musl-COPYRIGHT.txt.
const muslVersion = '1.2.5'

// Crates that publish no licence file of their own: their repository's text.
const upstreamTexts = {
  'ts-rs': 'ts-rs.txt'
}

const licenceFiles = folder =>
  existsSync(folder)
    ? readdirSync(folder)
        .filter(name => /^(LICEN[CS]E|COPYING|UNLICENSE)/i.test(name))
        .sort()
    : []

/**
 * The crates linked into the Keeper for one target: normal dependencies,
 * followed from hyper-keeper. A procedural macro runs only while compiling,
 * so neither it nor what it depends on is linked.
 */
const linkedCrates = triple => {
  const metadata = JSON.parse(
    execFileSync(
      'cargo',
      [
        'metadata',
        '--format-version',
        '1',
        '--filter-platform',
        triple,
        '--manifest-path',
        join(root, 'keeper/Cargo.toml')
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
  )
  const packages = new Map(metadata.packages.map(crate => [crate.id, crate]))
  const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]))
  const isMacro = crate =>
    crate.targets.some(target => target.kind.includes('proc-macro'))
  const linked = new Map()
  const visit = id => {
    for (const dep of nodes.get(id).deps) {
      if (!dep.dep_kinds.some(kind => kind.kind === null)) continue
      const crate = packages.get(dep.pkg)
      if (isMacro(crate) || linked.has(dep.pkg)) continue
      linked.set(dep.pkg, crate)
      visit(dep.pkg)
    }
  }
  visit(metadata.resolve.root)
  return [...linked.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
  )
}

const section = crate => {
  const folder = dirname(crate.manifest_path)
  const files = licenceFiles(folder)
  const texts =
    files.length > 0
      ? files.map(name => ({
          name,
          text: readFileSync(join(folder, name), 'utf8')
        }))
      : [
          {
            name: `${upstreamTexts[crate.name]} (from the crate's repository)`,
            text: readFileSync(
              join(npmDir, 'licenses', upstreamTexts[crate.name]),
              'utf8'
            )
          }
        ]
  const body = texts
    .map(({ name, text }) => `${name}:\n\n\`\`\`text\n${text.trimEnd()}\n\`\`\``)
    .join('\n\n')
  return `## ${crate.name} ${crate.version}\n\nLicence: ${crate.license}\nSource: ${crate.repository ?? `https://crates.io/crates/${crate.name}`}\n\n${body}\n`
}

const licenceText = name => readFileSync(join(npmDir, 'licenses', name), 'utf8')
const fenced = (name, text) => `${name}:\n\n\`\`\`text\n${text.trimEnd()}\n\`\`\``

const rustVersion = () =>
  execFileSync('rustc', ['--version'], { encoding: 'utf8' }).split(' ')[1]

const runtimeSections = triple => {
  const std = `## Rust standard library (core, alloc, std) ${rustVersion()}\n\nLicence: MIT OR Apache-2.0\nSource: https://github.com/rust-lang/rust\n\n${fenced('LICENSE-MIT', licenceText('rust-LICENSE-MIT.txt'))}\n\n${fenced('LICENSE-APACHE', licenceText('rust-LICENSE-APACHE.txt'))}\n`
  if (!triple.endsWith('-linux-musl')) return [std]
  const musl = `## musl libc ${muslVersion}\n\nLinked statically into this executable.\nLicence: MIT\nSource: https://musl.libc.org\n\n${fenced('COPYRIGHT', licenceText('musl-COPYRIGHT.txt'))}\n`
  return [std, musl]
}

const notices = () => {
  for (const [platform, triple] of Object.entries(targets)) {
    const crates = linkedCrates(triple)
    const runtime = runtimeSections(triple)
    const path = join(npmDir, `keeper-${platform}`, 'THIRD-PARTY-NOTICES.md')
    writeFileSync(
      path,
      `# Third-party notices\n\nThe Keeper executable in this package (target \`${triple}\`) links the Rust standard library${triple.endsWith('-linux-musl') ? ', musl libc' : ''} and these Rust crates from keeper/Cargo.lock. Crates used only while compiling, such as derive macros, are not linked and not listed. Each licence text follows; where a choice of licences is offered, all of its texts are included.\n\n${[...runtime, ...crates.map(section)].join('\n')}`
    )
    console.log(
      `keeper-${platform}: ${crates.length} crates (${crates.map(c => c.name).join(', ')})`
    )
  }
}

const assemble = (platform, binary, out) => {
  const template = join(npmDir, `keeper-${platform}`)
  if (!existsSync(join(template, 'package.json')))
    throw new Error(`No template npm/keeper-${platform}`)
  if (!existsSync(join(template, 'THIRD-PARTY-NOTICES.md')))
    throw new Error(`npm/keeper-${platform} has no THIRD-PARTY-NOTICES.md`)
  if (!existsSync(binary)) throw new Error(`No Keeper binary at ${binary}`)
  const pkg = readJson(join(template, 'package.json'))
  const hyper = readJson(join(root, 'packages/hyper/package.json'))
  if (pkg.version !== hyper.version)
    throw new Error(
      `${pkg.name} is ${pkg.version}, @on-mission/hyperdrive is ${hyper.version}`
    )
  const pinned = hyper.optionalDependencies?.[pkg.name]
  if (pinned !== pkg.version)
    throw new Error(
      `@on-mission/hyperdrive's optionalDependencies pin ${pkg.name} at ${pinned ?? 'nothing'}, not ${pkg.version}`
    )
  rmSync(out, { recursive: true, force: true })
  cpSync(template, out, { recursive: true })
  const exe = pkg.os[0] === 'win32' ? 'hyper-keeper.exe' : 'hyper-keeper'
  mkdirSync(join(out, 'bin'))
  copyFileSync(binary, join(out, 'bin', exe))
  chmodSync(join(out, 'bin', exe), 0o755)
  copyFileSync(join(root, 'LICENSE'), join(out, 'LICENSE'))
  console.log(`${pkg.name}@${pkg.version} -> ${out}`)
}

const [command, ...args] = process.argv.slice(2)
if (command === 'build' && args.length === 1) build(...args)
else if (command === 'notices' && args.length === 0) notices()
else if (command === 'assemble' && args.length === 3) assemble(...args)
else {
  console.error(
    'usage: node npm/keeper.mjs build <platform-arch>\n       node npm/keeper.mjs notices\n       node npm/keeper.mjs assemble <platform-arch> <keeper binary> <out dir>'
  )
  process.exit(2)
}
