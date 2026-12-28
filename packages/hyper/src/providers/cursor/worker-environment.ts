import { z } from 'zod'

/** Remove launch-only MCP credentials before the Cursor worker starts. */
export function takeCursorMcpEnvironment(
  environment: NodeJS.ProcessEnv
): Record<string, Record<string, string>> {
  const encoded = environment['HYPER_CURSOR_MCP_ENV']
  delete environment['HYPER_CURSOR_MCP_ENV']
  return encoded === undefined
    ? {}
    : z
        .record(z.string(), z.record(z.string(), z.string()))
        .parse(JSON.parse(encoded))
}
