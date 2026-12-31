// Bundles src/host/message-tail-worker.ts, with everything it imports, into the
// source text that message-tail-save.ts starts as a worker. Without --write it
// fails when the committed text is out of date.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const hyper = fileURLToPath(new URL('../', import.meta.url))
const target = `${hyper}src/host/message-tail-worker.gen.ts`
const result = await build({
  absWorkingDir: hyper,
  entryPoints: ['src/host/message-tail-worker.ts'],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  legalComments: 'none',
  write: false
})
const text = result.outputFiles[0].text.replace(/[\\`]|\$\{/g, '\\$&')
const generated = `// Generated from message-tail-worker.ts by \`pnpm run worker:write\`.
export const messageTailWorker = \`${text}\`
`
if (process.argv.includes('--write')) writeFileSync(target, generated)
else if (readFileSync(target, 'utf8') !== generated) {
  console.error(
    'message-tail-worker.gen.ts is out of date. Run `pnpm run worker:write` in packages/hyper.'
  )
  process.exitCode = 1
}
