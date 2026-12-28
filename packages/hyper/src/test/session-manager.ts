import { createSessionManagerForKeeper } from '../manager/index.js'

type Options = Parameters<typeof createSessionManagerForKeeper>[0]

export const createTestSessionManager = (
  options: Omit<Options, 'nodeBinary'> & Partial<Pick<Options, 'nodeBinary'>>
) =>
  createSessionManagerForKeeper({
    ...options,
    nodeBinary: options.nodeBinary ?? process.execPath
  })
