// node wait.mjs <seconds> <word>: waits, then prints the word. The suite's OS-neutral sleep.
// It writes its pid to STARTED-<word> as it starts, so a case can tell the command is really running.
import { writeFileSync } from 'node:fs'

const [seconds = '1', word = 'DONE'] = process.argv.slice(2)
try {
  writeFileSync(`STARTED-${word}`, `${process.pid}\n`)
} catch {
  // A folder it can't write to: the wait itself still runs.
}
setTimeout(() => console.log(word), Number(seconds) * 1000)
