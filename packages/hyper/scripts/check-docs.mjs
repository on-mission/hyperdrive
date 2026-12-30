// Checks the guides, the API reference and the README npm shows. The `ts` blocks
// of one page are one program, in order. Each keeps its line number, so an error
// in out/docs/getting-started.ts:40 is line 40 of getting-started.md. Links to
// files in the repository must resolve. docs/api comes from the types, and
// packages/hyper/README.md from the root README: --write updates both, and
// without it a difference fails.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Application } from 'typedoc'

const hyper = fileURLToPath(new URL('../', import.meta.url))
const root = resolve(hyper, '../..')
const samplesFolder = join(hyper, 'out/docs')
const committedApi = join(root, 'docs/api')
const write = process.argv.includes('--write')
const pages = {
  readme: 'README.md',
  'getting-started': 'docs/getting-started.md',
  'writing-a-provider': 'docs/writing-a-provider.md'
}
const relativeLink = /\]\((?!https?:|#)([^)#]+)/g
const relativeImageSource =
  /(<img\b[^>]*?\ssrc\s*=\s*["'])(?!https?:|\/\/|#)([^"']+)/gi
const imageFile = /\.(?:avif|gif|jpe?g|png|svg|webp)$/i
const blobRoot = 'https://github.com/on-mission/hyperdrive/blob/main'
const rawRoot = 'https://raw.githubusercontent.com/on-mission/hyperdrive/main'
const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')

process.chdir(hyper)
rmSync(samplesFolder, { recursive: true, force: true })
mkdirSync(samplesFolder, { recursive: true })
for (const [name, page] of Object.entries(pages)) {
  const text = read(join(root, page))
  for (const [, link] of text.matchAll(relativeLink))
    if (!existsSync(resolve(root, dirname(page), link)))
      throw new Error(`${page} links to ${link}, which does not exist.`)
  for (const [, , source] of text.matchAll(relativeImageSource))
    if (!existsSync(resolve(root, dirname(page), source)))
      throw new Error(`${page} uses image ${source}, which does not exist.`)
  let inside = false
  let samples = 0
  const lines = text.split('\n').map(line => {
    if (inside && line === '```') inside = false
    else if (inside) return line
    else if (line === '```ts') {
      inside = true
      samples += 1
    }
    return ''
  })
  if (samples === 0) throw new Error(`${page} has no TypeScript samples.`)
  writeFileSync(
    join(samplesFolder, `${name}.ts`),
    `${lines.join('\n')}\nexport {}\n`
  )
}

// TypeDoc compiles the samples with the source, and reports their errors.
const api = write ? committedApi : join(hyper, 'out/api')
const app = await Application.bootstrapWithPlugins({ out: api })
const project = await app.convert()
if (project === undefined) process.exit(1)
await app.generateOutputs(project)
if (app.logger.hasErrors()) process.exit(1)

const files = folder =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(folder.length + 1))
const outdated = write
  ? []
  : [...new Set([...files(api), ...files(committedApi)])]
      .filter(file => {
        const [made, committed] = [join(api, file), join(committedApi, file)]
        return (
          !existsSync(made) ||
          !existsSync(committed) ||
          read(made) !== read(committed)
        )
      })
      .map(file => join('docs/api', file))

const npmReadme = join(hyper, 'README.md')
const npmText = read(join(root, 'README.md'))
  .replaceAll(
    relativeLink,
    (_, link) => `](${imageFile.test(link) ? rawRoot : blobRoot}/${link}`
  )
  .replaceAll(
    relativeImageSource,
    (_, prefix, source) => `${prefix}${rawRoot}/${source}`
  )
if (write) writeFileSync(npmReadme, npmText)
else if (read(npmReadme) !== npmText) outdated.push('packages/hyper/README.md')

if (outdated.length > 0) {
  console.error(
    `Out of date. Run \`pnpm run docs:write\` and commit:\n${outdated.join('\n')}`
  )
  process.exitCode = 1
}
