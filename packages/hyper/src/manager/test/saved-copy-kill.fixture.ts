import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith('.') &&
      specifier.endsWith('.js') &&
      !context.parentURL?.includes('/node_modules/')
    )
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context)
    return nextResolve(specifier, context)
  }
})
const { openDerivedFile, prepareDerivedFile, savedCopyInterval } = await import(
  '../../host/derived-file.js'
)
savedCopyInterval.ms = 0

// Saves copies without a pause until the parent kills this process.
await prepareDerivedFile(process.argv[2]!, 5_000)
const file = openDerivedFile(process.argv[2]!, 5_000)!
for (let copy = 0; ; copy++) {
  await file.saveCopy(`${process.pid} ${copy}`, 1_000_000)
  if (copy === 0) process.send?.('saved')
}
