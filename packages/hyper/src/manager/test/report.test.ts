import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { createSessionManager, type Diagnostic } from '../../index.js'
import { grok } from '../../providers/grok-cli/index.js'

test.each([
  true,
  false
])('a provider reports to the consumer, or to nobody (report given: %s)', async given => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-report-'))
  const printed = vi.spyOn(process.stderr, 'write')
  const heard: Diagnostic[] = []
  const provider = grok({ clientName: 'Test' })
  let report: ((diagnostic: Diagnostic) => void) | undefined
  const manager = await createSessionManager({
    dataDirectory: root,
    keeperBinary: process.execPath,
    providers: [
      Object.assign(provider, {
        configure: (input: { report: (diagnostic: Diagnostic) => void }) => {
          report = input.report
        }
      })
    ],
    ...(given
      ? {
          report: (diagnostic: Diagnostic) => {
            heard.push(diagnostic)
            throw new Error('An observer must not break a provider.')
          }
        }
      : {})
  })
  try {
    printed.mockClear()
    const diagnostic = { message: 'a problem', provider: provider.id }
    report?.(diagnostic)
    expect(report).toBeDefined()
    expect(
      heard.filter(item => !item.message.startsWith('Startup phases '))
    ).toEqual(given ? [diagnostic] : [])
    expect(
      heard.filter(item => item.message.startsWith('Startup phases '))
    ).toHaveLength(given ? 1 : 0)
    expect(printed).not.toHaveBeenCalled()
  } finally {
    printed.mockRestore()
    await manager.close()
    await rm(root, { recursive: true, force: true })
  }
})
