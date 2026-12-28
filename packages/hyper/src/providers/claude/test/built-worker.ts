import type { claude } from '../index.js'
import { required } from './required.js'

/** Launches the built worker: these tests run from source, beside no built file. */
export const useBuiltWorker = (provider: ReturnType<typeof claude>): void => {
  const launch = provider.agent.launchSpec
  provider.agent.launchSpec = async input => {
    const spec = await launch(input)
    return {
      ...spec,
      args: spec.args.map(arg =>
        arg.endsWith('worker-main.js')
          ? required(process.env['HYPER_CLAUDE_WORKER_PATH'])
          : arg
      )
    }
  }
}
