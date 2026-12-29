import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createTestSessionManager } from '../../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { grok } from '../../grok-cli/index.js'
import { claude } from '../index.js'

const keeper = inject('hyperKeeperBinary')

test.skipIf(keeper === null)(
  'native options reach Claude and an idle change relaunches',
  async () => {
    if (keeper === null) return
    const root = await mkdtemp(join(testTempRoot(), 'hyper-options-'))
    const frames = join(root, 'frames')
    const provider = claude({ clientName: 'Hyper' })
    provider.agent.launchSpec = () => ({
      command: process.execPath,
      args: [
        '-e',
        `const fs=require('node:fs');const r=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');r.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start'){fs.appendFileSync(${JSON.stringify(frames)},JSON.stringify(x.options)+'\\n');say({kind:'started'});say({kind:'message',message:{type:'system',subtype:'init',session_id:'vendor'}})}if(x.kind==='input'){say({kind:'message',message:{type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'}});say({kind:'message',message:{type:'result',subtype:'success',is_error:false,user_message_uuids:[x.message.uuid],result:'ok'}})}})`
      ],
      cwd: root,
      env: { ...testAgentEnvironment(), PATH: process.env['PATH'] ?? '' },
      channels: [{ id: 'stdio', type: 'stdio' }]
    })
    const manager = await createTestSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: keeper,
      providers: [
        {
          ...provider,
          // The stand-in never runs a vendor program, not even to read models.
          models: {
            ...provider.models,
            catalogue: async () => ({
              provider: 'claude',
              plan: null,
              fetchedAt: 1,
              models: []
            })
          }
        },
        grok({ clientName: 'test' })
      ]
    })
    try {
      const base = {
        provider: 'claude',
        model: 'claude-haiku-5-5',
        folder: root,
        prompt: 'hi'
      }
      await expect(
        manager.startSession({
          ...base,
          harnessOptions: { claude: { cwd: '/elsewhere' } }
        })
      ).rejects.toMatchObject({
        kind: 'invalid-request',
        message: expect.stringContaining('cwd')
      })
      await expect(
        manager.startSession({
          ...base,
          provider: 'grok-cli',
          model: 'grok-4.7',
          harnessOptions: { 'grok-cli': { mystery: true } }
        })
      ).rejects.toMatchObject({
        kind: 'unsupported-by-provider',
        capability: 'harnessOptions',
        message: expect.stringContaining('mystery')
      })
      await expect(
        manager.startSession({
          ...base,
          harnessOptions: { claude: { extraArgs: { resume: 'other' } } }
        })
      ).rejects.toMatchObject({
        kind: 'invalid-request',
        message: expect.stringContaining('extraArgs.resume')
      })
      await expect(
        manager.startSession({
          ...base,
          harnessOptions: {
            claude: { settings: { fastMode: true, cleanupPeriodDays: 3 } }
          }
        })
      ).rejects.toMatchObject({
        kind: 'invalid-request',
        message: expect.stringContaining('settings.fastMode')
      })
      const { sessionId } = await manager.startSession({
        ...base,
        harnessOptions: {
          claude: { maxTurns: 3, extraArgs: { 'add-dir': '/extra' } },
          codex: { anything: 'kept' }
        }
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession({ sessionId })).state).toBe('idle')
      )
      expect(
        JSON.parse(
          (await readFile(frames, 'utf8')).trim().split('\n')[0] ?? '{}'
        )
      ).toMatchObject({ maxTurns: 3, extraArgs: { 'add-dir': '/extra' } })
      await manager.changeSelection({
        sessionId,
        model: base.model,
        harnessOptions: {
          claude: { maxTurns: 3, extraArgs: { 'add-dir': '/extra' } },
          codex: { anything: 'changed' }
        }
      })
      expect((await readFile(frames, 'utf8')).trim().split('\n')).toHaveLength(
        1
      )
      expect(
        (await manager.getSession({ sessionId })).harnessOptions?.['codex']
      ).toEqual({ anything: 'changed' })
      await manager.changeSelection({
        sessionId,
        model: base.model,
        harnessOptions: { claude: { maxTurns: 5 }, codex: { anything: 'kept' } }
      })
      await vi.waitFor(async () =>
        expect(
          (await readFile(frames, 'utf8')).trim().split('\n')
        ).toHaveLength(2)
      )
      expect(
        JSON.parse(
          (await readFile(frames, 'utf8')).trim().split('\n')[1] ?? '{}'
        )
      ).toMatchObject({ maxTurns: 5 })
      expect((await manager.getSession({ sessionId })).harnessOptions).toEqual({
        claude: { maxTurns: 5 },
        codex: { anything: 'kept' }
      })
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
