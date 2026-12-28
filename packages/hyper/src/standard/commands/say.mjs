// node say.mjs <word> | node say.mjs --file <path>: prints the word, or the file's contents.
import { readFileSync } from 'node:fs'

const [first, second] = process.argv.slice(2)
process.stdout.write(
  first === '--file' && second !== undefined
    ? readFileSync(second, 'utf8')
    : `${first ?? ''}\n`
)
