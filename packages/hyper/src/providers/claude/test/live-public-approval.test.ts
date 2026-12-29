import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../manager/public.js'
import { claude } from '../index.js'
import { useBuiltWorker } from './built-worker.js'
import { required } from './required.js'

test
  .skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')
  .each(['suggestion', 'plan'] as const)(
  'public Claude approval: %s',
  async mode => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-claude-public-approval-'))
    await writeFile(join(root, 'scratch.tmp'), 'test')
    await mkdir(join(root, 'providers'), { recursive: true })
    await symlink(
      required(process.env['HYPER_CLAUDE_SDK_DIRECTORY']),
      join(root, 'providers', 'claude'),
      'dir'
    )
    const provider = claude({
      clientName: 'hyper-approval-live',
      executable: required(process.env['HYPER_CLAUDE_EXECUTABLE']),
      dataDirectory: root
    })
    useBuiltWorker(provider)
    const initial = provider.agent.fold.initial
    provider.agent.fold.initial = input =>
      initial({
        ...input,
        settings: {
          ...input.settings,
          settingSources: [],
          ...(mode === 'plan' ? { askTools: ['Bash'] } : {})
        }
      })
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [provider],
      keeperBinary: required(process.env['HYPER_KEEPER_BINARY'])
    })
    let passed = false
    try {
      const { sessionId } = await manager.startSession({
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settings:
          mode === 'plan'
            ? { permission: 'supervised', interaction: 'plan' }
            : { permission: 'supervised' },
        folder: root,
        prompt:
          mode === 'plan'
            ? 'Plan to run `printf hi` with Bash. Submit the plan for approval, then carry it out.'
            : 'Use Bash to run `rm -f scratch.tmp` twice, as separate calls.'
      })
      const read = async () => {
        const entries: PublicEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        return entries
      }
      let selected:
        | Extract<PublicEntry, { type: 'approval.requested' }>
        | undefined
      await vi.waitFor(
        async () => {
          const entries = await read()
          selected = entries.find(
            (
              entry
            ): entry is Extract<PublicEntry, { type: 'approval.requested' }> =>
              entry.type === 'approval.requested' &&
              (mode === 'suggestion'
                ? entry.choices.some(choice =>
                    choice.id.startsWith('suggestion-')
                  )
                : JSON.stringify(entry.request).includes('ExitPlanMode'))
          )
          expect(selected).toBeDefined()
        },
        { timeout: 60_000 }
      )
      const approval = required(selected)
      const offered = JSON.parse(JSON.stringify(approval.request)) as {
        toolInput: Record<string, string>
        options?: { suggestions?: Array<{ type: string; destination: string }> }
      }
      if (mode === 'plan')
        expect(offered.toolInput['plan']).toEqual(expect.any(String))
      const suggestions = offered.options?.suggestions ?? []
      const preferred = suggestions.findIndex(
        item => item.destination === 'session' && item.type === 'setMode'
      )
      const sessionIndex =
        preferred >= 0
          ? preferred
          : suggestions.findIndex(item => item.destination === 'session')
      if (mode === 'suggestion' && sessionIndex < 0) {
        console.log(
          'Claude offered no session-scoped suggestion; skipping live selection.'
        )
        passed = true
        return
      }
      const choice =
        mode === 'suggestion'
          ? `suggestion-${sessionIndex + 1}`
          : 'approve-once'
      if (mode === 'suggestion')
        expect(approval.choices.find(item => item.id === choice)?.scope).toBe(
          'session'
        )
      await manager.answerApproval({
        sessionId,
        approvalId: approval.approvalId,
        commandId: `answer-${mode}`,
        ...(mode === 'plan'
          ? { response: { behavior: 'allow', updatedInput: offered.toolInput } }
          : { choiceId: choice })
      })
      const answered = new Set([approval.approvalId])
      await vi.waitFor(
        async () => {
          const entries = await read()
          for (const entry of entries) {
            if (
              entry.type !== 'approval.requested' ||
              answered.has(entry.approvalId)
            )
              continue
            answered.add(entry.approvalId)
            await manager.answerApproval({
              sessionId,
              approvalId: entry.approvalId,
              choiceId: 'approve-once',
              commandId: `extra-${answered.size}`
            })
          }
          expect(
            entries.some(
              entry =>
                entry.type === 'tool.completed' &&
                (mode === 'suggestion' || entry.output.includes('hi'))
            )
          ).toBe(true)
          expect(entries.some(entry => entry.type === 'turn.completed')).toBe(
            true
          )
        },
        { timeout: 60_000 }
      )
      if (mode === 'suggestion') {
        const entries = await read()
        const requests = entries.filter(
          entry =>
            entry.type === 'approval.requested' &&
            entry.request &&
            JSON.stringify(entry.request).includes('rm -f scratch.tmp')
        )
        expect(requests).toHaveLength(1)
      } else {
        const modes: string[] = []
        await manager.read({ sessionId, raw: true }, entry => {
          if (
            entry.type !== 'raw' ||
            entry.frame === null ||
            typeof entry.frame !== 'object' ||
            Array.isArray(entry.frame)
          )
            return
          const message = entry.frame['message']
          if (
            message !== null &&
            typeof message === 'object' &&
            !Array.isArray(message) &&
            typeof message['permissionMode'] === 'string'
          )
            modes.push(message['permissionMode'])
        })
        expect(modes).toContain('plan')
        expect(modes.at(-1)).toBe('default')
        console.log(`Claude reported permission modes: ${modes.join(', ')}`)
      }
      passed = true
    } finally {
      await manager.close()
      if (passed) await rm(root, { recursive: true, force: true })
      else console.log(`Failed public approval record retained: ${root}`)
    }
  },
  150_000
)
