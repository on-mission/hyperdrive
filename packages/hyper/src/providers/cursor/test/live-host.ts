import { fileURLToPath } from 'node:url'
import type { InstallStart } from '../../setup.js'
import { cursor } from '../index.js'

type CursorProvider = ReturnType<typeof cursor>

/** Worker main from this package's `dist` build. */
export const cursorBuiltWorkerPath = (): string =>
  fileURLToPath(
    new URL(
      '../../../../dist/providers/cursor/cursor-worker-main.js',
      import.meta.url
    )
  )

/** A Cursor provider that launches the built worker: these tests run from source, beside no built file. */
export const builtCursor = (
  options: Parameters<typeof cursor>[0]
): CursorProvider => {
  const provider = cursor(options)
  const launch = provider.agent.launchSpec
  provider.agent.launchSpec = async input => {
    const spec = await launch(input)
    return {
      ...spec,
      args: spec.args.map(arg =>
        arg.endsWith('cursor-worker-main.js') ? cursorBuiltWorkerPath() : arg
      )
    }
  }
  return provider
}

const installBusy = (install: InstallStart): boolean =>
  install.outcome === 'not-offered' &&
  install.reason.includes('Installer run') &&
  install.reason.includes('still running')

/** Wait out a concurrent in-process SDK install (live tests may run in parallel). */
export const ensureCursorSdkInstalled = async (
  provider: CursorProvider
): Promise<void> => {
  const installRef = provider.setup?.install
  if (installRef === undefined) return
  for (let attempt = 0; attempt < 120; attempt++) {
    const install = await installRef({})
    if (install.outcome === 'started') {
      await install.run.result
      return
    }
    if (install.outcome === 'not-needed') return
    if (installBusy(install)) {
      await new Promise(resolve => setTimeout(resolve, 500))
      continue
    }
    throw new Error(`Cursor SDK install: ${install.outcome}`)
  }
  throw new Error('Cursor SDK install timed out waiting for a concurrent run.')
}
