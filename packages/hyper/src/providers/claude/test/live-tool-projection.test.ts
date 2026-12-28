import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { ClaudeEnvironment } from '../environment.js'
import { fixtureProvider } from './fixture-provider.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'live command output and file edit project to tool events',
  async () => {
    const root = await mkdtemp('/tmp/hctp-')
    await mkdir(join(root, 'socket'))
    await writeFile(join(root, 'sample.txt'), 'old\n')
    const bundle = fixtureProvider()
    const events: Array<Record<string, unknown>> = []
    const failures: unknown[] = []
    let sessionId: SessionId | undefined
    let cleaning = false
    let passed = false
    const host = createKeeperHost({
      nodeBinary: process.execPath,
      directory: join(root, 'host'),
      socketRoot: join(root, 'socket'),
      keeperBinary: required(process.env['HYPER_KEEPER_BINARY']),
      providers: [bundle],
      onFailure(_id, failure) {
        failures.push(failure)
      },
      onExited(_id, exit) {
        if (!cleaning) failures.push(exit)
      },
      onRequest(id, request, what) {
        if (what.kind === 'approval')
          void host
            .send({
              sessionId: id,
              id: request,
              command: { type: 'answer', request, answer: 'approve-once' }
            })
            .catch(error => failures.push(String(error)))
      },
      onCommit(_id, batch) {
        for (const item of batch.display) events.push(item.event)
      }
    })
    try {
      expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual([])
      sessionId = await host.createSession({
        providerId: bundle.id,
        settings: {
          nodePath: process.execPath,
          workerPath: required(process.env['HYPER_CLAUDE_WORKER_PATH']),
          sdkDirectory: required(process.env['HYPER_CLAUDE_SDK_DIRECTORY']),
          pathToClaudeCodeExecutable: required(
            process.env['HYPER_CLAUDE_EXECUTABLE']
          ),
          folder: root,
          env: ClaudeEnvironment.base({ clientName: 'hyper-live-fixture' }),
          model: 'claude-haiku-5-5',
          settingSources: [],
          settings: { permission: 'supervised' },
          askTools: ['Bash', 'Edit']
        },
        declaredTools: { hash: '', tools: [] }
      })
      await host.send({
        sessionId,
        id: 'first',
        command: {
          type: 'prompt',
          text: 'Use Bash to run `printf hello`. Then use Edit to change sample.txt from old to new. Reply done.'
        }
      })
      await vi.waitFor(
        () => {
          expect(failures).toEqual([])
          expect(events.some(e => e['type'] === 'turn.completed')).toBe(true)
        },
        { timeout: 60_000 }
      )
      const bash = events.find(
        e => e['type'] === 'tool.started' && e['name'] === 'Bash'
      )
      const edit = events.find(
        e => e['type'] === 'tool.started' && e['name'] === 'Edit'
      )
      expect(bash).toBeDefined()
      expect(edit).toBeDefined()
      expect(
        events.find(
          e =>
            e['type'] === 'tool.completed' &&
            e['toolCallId'] === bash?.['toolCallId']
        )
      ).toMatchObject({
        status: 'completed',
        output: expect.stringContaining('hello')
      })
      expect(
        events.find(
          e =>
            e['type'] === 'tool.completed' &&
            e['toolCallId'] === edit?.['toolCallId']
        )
      ).toMatchObject({
        status: 'completed',
        changes: [
          expect.objectContaining({
            path: expect.stringContaining('sample.txt'),
            before: expect.stringContaining('old'),
            after: expect.stringContaining('new')
          })
        ]
      })
      passed = true
    } finally {
      cleaning = true
      if (sessionId !== undefined)
        await host.stopAgent({ sessionId }).catch(() => {})
      await host.release().catch(() => {})
      if (passed) await rm(root, { recursive: true, force: true })
      else console.log(`Failed live record retained: ${root}`)
    }
  },
  90_000
)
