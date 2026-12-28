import { loadClaudeSdk } from './sdk-install.js'
import { takeClaudeMcpEnvironment } from './worker-environment.js'
import { claudeErrorFrame, serveClaudeWorker } from './worker-stdio.js'

// This launch-only carrier never reaches the SDK child environment or stdio.
const encodedMcpEnvironment = process.env['HYPER_CLAUDE_MCP_ENV']
delete process.env['HYPER_CLAUDE_MCP_ENV']

// Production launch requires an explicitly supplied provider SDK directory.
const directory = process.argv[2]
if (directory === undefined || directory.length === 0) {
  const error = new Error('Claude worker SDK directory is required.')
  process.stdout.write(`${JSON.stringify(claudeErrorFrame(error))}\n`)
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
} else {
  try {
    const temporary = { HYPER_CLAUDE_MCP_ENV: encodedMcpEnvironment }
    const mcpEnvironment = takeClaudeMcpEnvironment(temporary)
    const sdk = await loadClaudeSdk(directory)
    const mode = process.argv[3]
    if (mode === '--delete-scratch') {
      const [, , , , id, folder] = process.argv
      if (id === undefined || folder === undefined)
        throw new Error(
          'Claude scratch deletion requires a session and folder.'
        )
      if (typeof sdk.deleteSession !== 'function') process.exitCode = 2
      else await sdk.deleteSession(id, { dir: folder })
    } else
      serveClaudeWorker({
        stdin: process.stdin,
        stdout: process.stdout,
        sdk,
        mcpEnvironment,
        executable: process.argv[3]
      })
  } catch (error) {
    const frame = claudeErrorFrame(error)
    process.stdout.write(`${JSON.stringify(frame)}\n`)
    const message = frame.message
    process.stderr.write(`Claude worker could not start: ${message}\n`)
    process.exitCode = 1
  }
}
