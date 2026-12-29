import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SharedEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../index.js'
import { codex } from '../index.js'
import { liveApproval } from './live-choice.js'

test.skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')(
  'public Codex passes an offered session or plain approval',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-codex-approval-'))
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [
        codex({ clientName: 'Hyper live test', dataDirectory: root })
      ],
      keeperBinary: join(
        process.cwd(),
        '../../keeper/target/debug/hyper-keeper'
      )
    })
    try {
      const { sessionId } = await manager.startSession({
        provider: 'codex',
        folder: root,
        model: 'gpt-6.1-terra',
        settings: { permission: 'supervised' },
        commandId: 'command',
        prompt: `Run exactly this command with elevated permissions: echo hi-${randomUUID()}. Then reply done.`
      })
      const events: SharedEntry[] = []
      const unsubscribe = await manager.subscribe(
        { sessionId, after: null },
        event => {
          events.push(event)
        }
      )
      await vi.waitFor(
        () =>
          expect(
            events.some(
              x =>
                x.type === 'approval.requested' || x.type === 'turn.completed'
            )
          ).toBe(true),
        { timeout: 60000 }
      )
      const request = events.find(x => x.type === 'approval.requested')
      assert.ok(request)
      const choice = liveApproval(request, true)
      expect(choice).not.toBeNull()
      if (choice === null)
        throw new Error('Codex did not offer plain or session approval')
      if (choice.decision === 'accept')
        console.log('Codex did not offer acceptForSession; using plain accept.')
      expect(
        await manager.answerApproval({
          sessionId,
          approvalId: request.approvalId,
          commandId: 'approve-session',
          choiceId: choice.id
        })
      ).toEqual({ outcome: 'approved' })
      await vi.waitFor(
        () => expect(events.some(x => x.type === 'turn.completed')).toBe(true),
        { timeout: 60000 }
      )
      expect(
        events.some(
          x => x.type === 'tool.completed' && JSON.stringify(x).includes('hi')
        )
      ).toBe(true)
      unsubscribe()
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  150000
)

test.skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')(
  'public Codex switches from plan back to a command',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-codex-plan-'))
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [
        codex({ clientName: 'Hyper live test', dataDirectory: root })
      ],
      keeperBinary: join(
        process.cwd(),
        '../../keeper/target/debug/hyper-keeper'
      )
    })
    try {
      const plan = await manager.startSession({
        provider: 'codex',
        folder: root,
        model: 'gpt-6.1-terra',
        settings: { permission: 'supervised', interaction: 'plan' },
        commandId: 'plan',
        prompt: 'Make a one-step plan to say hi.'
      })
      const planEvents: SharedEntry[] = []
      const stop = await manager.subscribe(
        { sessionId: plan.sessionId, after: null },
        event => {
          planEvents.push(event)
        }
      )
      await vi.waitFor(
        () =>
          expect(planEvents.some(x => x.type === 'turn.completed')).toBe(true),
        { timeout: 60000 }
      )
      expect(planEvents.find(x => x.type === 'turn.completed')?.outcome).toBe(
        'completed'
      )
      await manager.changeSelection({
        sessionId: plan.sessionId,
        model: 'gpt-6.1-terra',
        settings: { permission: 'full', interaction: 'default' }
      })
      await manager.send({
        queue: false,
        sessionId: plan.sessionId,
        commandId: 'after-plan',
        prompt:
          'Run exactly this shell command: echo PLAN-EXIT-OK. Then reply done.'
      })
      await vi.waitFor(
        () =>
          expect(
            planEvents.filter(x => x.type === 'turn.completed')
          ).toHaveLength(2),
        { timeout: 60000 }
      )
      expect(
        planEvents.some(
          x =>
            x.type === 'tool.completed' &&
            JSON.stringify(x).includes('PLAN-EXIT-OK')
        )
      ).toBe(true)
      stop()
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  150000
)
