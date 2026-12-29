import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { SharedEntry } from '../../../events/schema.js'
import { createTestSessionManager } from '../../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const binary = inject('hyperKeeperBinary')
const script = String.raw`
const fs=require('node:fs'); const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\n');
rl.on('line',line=>{ const x=JSON.parse(line);
 if(x.method==='initialize') return say({id:x.id,result:{}});
 if(x.method==='thread/start'||x.method==='thread/resume') return say({id:x.id,result:{thread:{id:'thread'}}});
 if(x.method==='turn/start'){ fs.appendFileSync('turns',JSON.stringify(x.params)+'\n'); const id=x.id; say({id:x.id,result:{turn:{id}}}); say({method:'turn/started',params:{threadId:'thread',turn:{id}}}); say({method:'turn/completed',params:{threadId:'thread',turn:{id,status:'completed'}}}); }
});`

test.skipIf(binary === null).each(['listed', 'unlisted'] as const)(
  'clearing Codex permission on an %s model applies the launch default through reopen',
  async kind => {
    const modelId = kind === 'listed' ? 'model' : 'unlisted'
    const root = await mkdtemp(join(testTempRoot(), 'hyper-codex-default-'))
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    const provider = {
      ...base,
      agent: {
        ...base.agent,
        launchSpec: () => ({
          command: process.execPath,
          args: ['-e', script],
          cwd: root,
          env: testAgentEnvironment(),
          channels: [{ id: 'stdio', type: 'stdio' as const }]
        })
      },
      models: {
        ...base.models,
        catalogue: async () =>
          catalogueSchema.parse({
            provider: 'codex',
            plan: null,
            fetchedAt: 1,
            models: [
              {
                id: 'model',
                maker: 'Test',
                family: null,
                version: null,
                displayName: 'Model',
                recommended: true,
                contextWindow: null,
                options: [
                  {
                    id: 'permission',
                    label: 'Permission',
                    role: 'permission',
                    kind: 'select',
                    default: 'full',
                    apply: {
                      when: 'start',
                      unset: 'send-default',
                      scope: 'session'
                    },
                    choices: [
                      { id: 'supervised', label: 'Supervised' },
                      { id: 'full', label: 'Full' }
                    ]
                  }
                ]
              }
            ]
          })
      }
    }
    const options = {
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root, 's'),
      keeperBinary: binary!,
      providers: [provider]
    }
    let manager = await createTestSessionManager(options)
    const session = { sessionId: 'session' }
    const waitTurn = async (count: number) =>
      vi.waitFor(async () => {
        const entries: SharedEntry[] = []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        expect(
          entries.filter(entry => entry.type === 'turn.completed')
        ).toHaveLength(count)
      })
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: modelId,
        folder: root,
        prompt: 'first',
        commandId: 'first',
        settings: { permission: 'supervised' }
      })
      await waitTurn(1)
      await expect(
        manager.changeSelection({
          ...session,
          model: modelId,
          settings: { permission: null }
        })
      ).resolves.toMatchObject({
        settings: kind === 'listed' ? { permission: 'full' } : {}
      })
      expect((await manager.getSession(session)).settings).toEqual(
        kind === 'listed' ? { permission: 'full' } : {}
      )
      await manager.send({
        queue: false,
        ...session,
        prompt: 'second',
        commandId: 'second'
      })
      await waitTurn(2)
      await manager.close()
      manager = await createTestSessionManager(options)
      expect((await manager.getSession(session)).settings).toEqual(
        kind === 'listed' ? { permission: 'full' } : {}
      )
      await manager.send({
        queue: false,
        ...session,
        prompt: 'third',
        commandId: 'third'
      })
      await waitTurn(3)
      const turns = (await readFile(join(root, 'turns'), 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
      expect(turns.map(turn => turn.sandboxPolicy.type)).toEqual([
        'readOnly',
        'dangerFullAccess',
        'dangerFullAccess'
      ])
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)
