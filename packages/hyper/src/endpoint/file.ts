import { z } from 'zod'
import { unreachable } from '../failure.js'
import { dataFolder } from '../platform/data-folder.js'
import { readJson } from '../platform/file-io.js'
import { processOwnerSchema } from '../platform/index.js'

// The owner's start sits flat after its pid, in exactly one host's shape.
export const endpointSchema = processOwnerSchema(
  { tokenFile: z.string().min(1) },
  { before: { port: z.number().int().min(1).max(65535) } }
)

export type EndpointFile = z.infer<typeof endpointSchema>

export type EndpointRead =
  | { status: 'missing' }
  | { status: 'invalid'; cause?: Error }
  | { status: 'found'; endpoint: EndpointFile }

export const readEndpointFile = async (
  dataDirectory: string
): Promise<EndpointRead> => {
  const loaded = await readJson(dataFolder.endpoint(dataDirectory))
  switch (loaded.status) {
    case 'missing':
      return { status: 'missing' }
    case 'corrupt':
      return { status: 'invalid', cause: loaded.cause }
    case 'found': {
      const parsed = endpointSchema.safeParse(loaded.json)
      if (!parsed.success) return { status: 'invalid' }
      return { status: 'found', endpoint: parsed.data }
    }
    default:
      return unreachable(loaded)
  }
}
