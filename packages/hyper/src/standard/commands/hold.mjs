// node hold.mjs <marker> [seconds]: a parent that starts a child, writes "<parent pid> <child pid>"
// to <marker>, waits for the child, and only then writes SURVIVED. The Stop case reads both pids.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const [marker, seconds = '20'] = process.argv.slice(2)
if (marker === undefined) {
  console.error('Usage: node hold.mjs <marker> [seconds]')
  process.exit(2)
}
// The child writes SURVIVED itself when its time is up, so a Stop that ends
// only the parent still shows.
const child = spawn(
  process.execPath,
  [
    '-e',
    `setTimeout(() => require('node:fs').writeFileSync('SURVIVED', 'child'), ${Number(seconds) * 1000})`
  ],
  { stdio: 'ignore' }
)
writeFileSync(marker, `${process.pid} ${child.pid}\n`)
child.on('exit', code => {
  if (code === 0) writeFileSync('SURVIVED', 'parent')
  process.exit(code ?? 1)
})
