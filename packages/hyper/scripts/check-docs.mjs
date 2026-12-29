// Type-checks the TypeScript samples in the guides. The `ts` blocks of one page
// are one program, in order. Each keeps its line number, so an error in
// out/docs/getting-started.ts:40 is line 40 of getting-started.md. Links to
// files in the repository must resolve.
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const hyper = fileURLToPath(new URL('../', import.meta.url))
const pages = {
  readme: '../../README.md',
  'package-readme': 'README.md',
  'getting-started': '../../docs/getting-started.md',
  'writing-a-provider': '../../docs/writing-a-provider.md'
}

rmSync(`${hyper}out/docs`, { recursive: true, force: true })
mkdirSync(`${hyper}out/docs`, { recursive: true })
for (const [name, page] of Object.entries(pages)) {
  let inside = false
  let samples = 0
  const text = readFileSync(hyper + page, 'utf8')
  for (const [, link] of text.matchAll(/\]\(((?!https?:|#)[^)#]+)/g))
    if (!existsSync(resolve(dirname(hyper + page), link)))
      throw new Error(`${page} links to ${link}, which does not exist.`)
  const lines = text.split(/\r?\n/).map(line => {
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
    `${hyper}out/docs/${name}.ts`,
    `${lines.join('\n')}\nexport {}\n`
  )
}

const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const { status } = spawnSync(
  process.execPath,
  [tsc, '-p', 'tsconfig.docs.json'],
  { cwd: hyper, stdio: 'inherit' }
)
process.exitCode = status ?? 1
