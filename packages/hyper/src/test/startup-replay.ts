import { basename } from 'node:path'
import { vi } from 'vitest'
import * as keeperClient from '../keeper/client.js'

/** Pause a real Keeper's first replay watch after its lease has been taken. */
export const pauseStartupReplay = (sessionId: string) => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<'resume' | 'fail' | 'closed'>()
  let intercepted = false
  const connect = keeperClient.connectKeeper
  const spy = vi
    .spyOn(keeperClient, 'connectKeeper')
    .mockImplementation(async (...args) => {
      const keeper = await connect(...args)
      if (keeper === null || intercepted || basename(args[0]) !== sessionId)
        return keeper
      intercepted = true
      const { watch, close } = keeper
      return Object.assign(keeper, {
        async *watch(from: Parameters<typeof watch>[0]) {
          entered.resolve()
          const action = await gate.promise
          if (action === 'fail') throw new Error('Paused replay failed.')
          if (action === 'resume') yield* watch(from)
        },
        close(reason?: unknown) {
          gate.resolve('closed')
          close(reason)
        }
      })
    })
  return {
    entered: entered.promise,
    finish: gate.resolve,
    restore: () => spy.mockRestore()
  }
}
