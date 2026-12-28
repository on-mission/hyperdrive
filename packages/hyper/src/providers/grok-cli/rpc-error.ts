import { z } from 'zod'

// Badly shaped error fields read as absent, so a malformed vendor error does
// not make the whole frame unreadable.
export const grokRpcErrorSchema = z
  .object({
    code: z.number().int().optional().catch(undefined),
    message: z.string().optional().catch(undefined),
    data: z
      .union([
        // session/set_model refuses an unknown id with data as this string.
        z.string().min(1),
        z.object({
          message: z.string().optional().catch(undefined),
          http_status: z.number().int().optional().catch(undefined)
        })
      ])
      .optional()
      .catch(undefined)
  })
  .optional()
  .catch(undefined)

export type GrokRpcError = z.infer<typeof grokRpcErrorSchema>
export type GrokTerminalError = NonNullable<z.infer<typeof grokRpcErrorSchema>>
