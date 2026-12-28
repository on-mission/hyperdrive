import { captureErrorFields } from '../../failure.js'
import { hydrateSdkLocalModelCatalogFromLaunchEnv } from './local-model-catalog.js'
import {
  loadCursorSdkFromEntry,
  sdkSupportsToolApproval
} from './sdk-install.js'
import { takeCursorMcpEnvironment } from './worker-environment.js'
import { serveCursorWorker } from './worker-stdio.js'

const encodedMcpEnvironment = process.env['HYPER_CURSOR_MCP_ENV']
delete process.env['HYPER_CURSOR_MCP_ENV']

const sdkEntryPath = process.argv[2]
if (sdkEntryPath === undefined || sdkEntryPath.length === 0) {
  process.stderr.write('Cursor worker SDK entry path is required.\n')
  process.exitCode = 1
} else {
  try {
    hydrateSdkLocalModelCatalogFromLaunchEnv()
    const temporary = { HYPER_CURSOR_MCP_ENV: encodedMcpEnvironment }
    const mcpEnvironment = takeCursorMcpEnvironment(temporary)
    const loadedVersion =
      process.argv[3] !== undefined && process.argv[3].length > 0
        ? process.argv[3]
        : null
    const sdk = await loadCursorSdkFromEntry(sdkEntryPath)
    serveCursorWorker({
      stdin: process.stdin,
      stdout: process.stdout,
      sdk,
      mcpEnvironment,
      toolApproval:
        loadedVersion !== null && sdkSupportsToolApproval(loadedVersion)
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stdout.write(
      `${JSON.stringify({ kind: 'error', message, error: captureErrorFields(error) })}\n`
    )
    process.stderr.write(`Cursor worker could not start: ${message}\n`)
    process.exitCode = 1
  }
}
