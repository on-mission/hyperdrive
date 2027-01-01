import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { DurableSessionStore } from '../../../host/session-store.js'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')
const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');let active=null;
function finish(id){const turn='turn-'+id;active=turn;if(id!=='command/first/0')say({id,result:{turn:{id:turn}}});say({method:'turn/started',params:{threadId:'thread',turn:{id:turn}}});if(id!=='command/first/0'||fs.existsSync('finish-first')){say({method:'turn/completed',params:{threadId:'thread',turn:{id:turn,status:'completed'}}});if(id==='command/first/0')fs.writeFileSync('first-ended','');active=null}else if(id==='command/first/0'){const t=setInterval(()=>{if(!fs.existsSync('finish-later'))return;clearInterval(t);say({method:'turn/completed',params:{threadId:'thread',turn:{id:turn,status:'completed'}}});active=null},5)}}
rl.on('line',line=>{const x=JSON.parse(line);fs.appendFileSync('wire',line+'\\n');
if(x.method==='initialize')return say({id:x.id,result:{}});
if(x.method==='account/rateLimits/read')return say({id:x.id,result:{rateLimits:null}});
if(x.method==='thread/start'||x.method==='thread/resume')return say({id:x.id,result:{thread:{id:'thread'}}});
if(x.method==='turn/start'){if(x.id==='command/first/0'){say({id:x.id,result:{turn:{id:'turn-'+x.id}}});fs.writeFileSync('first-written','');const t=setInterval(()=>{if(!fs.existsSync('release-first'))return;clearInterval(t);finish(x.id)},5);return}if(fs.existsSync('hold-next')){fs.writeFileSync('next-written','');return}finish(x.id);return}
if(x.method==='turn/steer'){say({id:x.id,result:{turnId:active}});say({method:'item/completed',params:{threadId:'thread',turnId:active,item:{type:'userMessage',id:'echo-'+x.id,clientId:x.params.clientUserMessageId,content:x.params.input}}});return}
if(x.method==='turn/interrupt'){say({id:x.id,result:{}});if(active)say({method:'turn/completed',params:{threadId:'thread',turn:{id:active,status:'interrupted'}}});active=null;return}
});`

const setup = async (steer = false) => {
  if (keeperBinary === null) throw new Error('Keeper unavailable')
  const root = await mkdtemp(join(testTempRoot(), 'hyper-resend-'))
  const base = codex({ clientName: 'fixture', dataDirectory: root })
  const provider = {
    ...base,
    support: { ...base.support, images: { steer } },
    agent: {
      ...base.agent,
      driver: {
        encode(...args: Parameters<typeof base.agent.driver.encode>) {
          const [state, command, id] = args
          const result = base.agent.driver.encode(state, command, id)
          if (
            !Array.isArray(result) ||
            command.type !== 'prompt' ||
            !command.images
          )
            return result
          return result.map(write => {
            if (!('bytes' in write)) return write
            const frame = JSON.parse(Buffer.from(write.bytes).toString())
            if (frame.method !== 'turn/start') return write
            frame.params.probeImages = command.images
            return {
              ...write,
              bytes: Buffer.from(JSON.stringify(frame) + '\n')
            }
          })
        }
      },
      launchSpec: () => ({
        command: process.execPath,
        args: ['-e', script],
        cwd: root,
        env: testAgentEnvironment(),
        channels: [{ type: 'stdio' as const, id: 'stdio' as const }]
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
              id: 'fixture',
              maker: 'Test',
              family: null,
              version: null,
              displayName: 'Fixture',
              contextWindow: null,
              options: []
            }
          ]
        })
    }
  }
  const options = {
    nodeBinary: process.execPath,
    dataDirectory: join(root, 'data'),
    socketRoot: testSocketRoot(root),
    keeperBinary,
    providers: [provider]
  }
  return {
    root,
    options,
    manager: await createSessionManagerForKeeper(options)
  }
}
const writes = async (root: string) =>
  (await readFile(join(root, 'wire'), 'utf8'))
    .trim()
    .split('\n')
    .map(
      line =>
        JSON.parse(line) as {
          id?: string
          method?: string
          params?: { input?: unknown; probeImages?: unknown }
        }
    )

test.skipIf(keeperBinary === null)(
  'image paths are read at write, kept as paths in history, and same-id retries do not write again',
  async () => {
    const { root, options, manager: initial } = await setup()
    let manager = initial
    const session = { sessionId: 'session' }
    try {
      await writeFile(join(root, 'finish-first'), '')
      await writeFile(join(root, 'release-first'), '')
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(
        async () =>
          expect((await manager.getSession(session)).activeTurnId).toBeNull(),
        { timeout: 10000 }
      )
      const path = join(root, 'image.png')
      await writeFile(path, 'picture content')
      const input = {
        ...session,
        commandId: 'picture',
        prompt: '',
        images: [{ path }],
        queue: false
      }
      await manager.send(input)
      await vi.waitFor(
        async () =>
          expect(
            (await writes(root)).filter(x => x.id === 'command/picture/0')
          ).toHaveLength(1),
        { timeout: 10000 }
      )
      expect(
        (await writes(root)).find(x => x.id === 'command/picture/0')?.params
          ?.probeImages
      ).toEqual([
        { path, data: Buffer.from('picture content').toString('base64') }
      ])
      const history: unknown[] = []
      await manager.read(session, e => {
        history.push(e)
      })
      expect(history).toContainEqual(
        expect.objectContaining({ type: 'message.user', images: [{ path }] })
      )
      expect(JSON.stringify(history)).not.toContain(
        Buffer.from('picture content').toString('base64')
      )
      expect(JSON.stringify(await manager.getSession(session))).not.toContain(
        Buffer.from('picture content').toString('base64')
      )
      await manager.detach()
      manager = await createSessionManagerForKeeper(options)
      await manager.send(input)
      expect(
        (await writes(root)).filter(x => x.id === 'command/picture/0')
      ).toHaveLength(1)
      await expect(
        manager.send({ ...input, images: [{ path: path + '-other' }] })
      ).rejects.toMatchObject({ refusal: 'command-id-conflict' })
      await expect(
        manager.send({
          queue: false,
          ...session,
          prompt: '',
          images: [{ path: path + '-missing' }],
          commandId: 'missing'
        })
      ).rejects.toThrow('ENOENT')
      expect(
        (await writes(root)).filter(x => x.id === 'command/missing/0')
      ).toHaveLength(0)
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'queued agent images survive detach and are delivered once after the active turn',
  async () => {
    const { root, options, manager: initial } = await setup()
    let manager = initial
    const session = { sessionId: 'queued-session' }
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      const path = join(root, 'queued.png')
      await writeFile(path, 'queued image')
      const message = {
        ...session,
        prompt: '',
        images: [{ path }],
        queue: true,
        commandId: 'agent-image'
      }
      expect(await manager.send(message)).toBe('queued')
      const before: unknown[] = []
      await manager.read(session, e => {
        before.push(e)
      })
      expect(before).toContainEqual(
        expect.objectContaining({ type: 'message.queued', images: [{ path }] })
      )
      await manager.detach()
      manager = await createSessionManagerForKeeper(options)
      await writeFile(join(root, 'finish-first'), '')
      await writeFile(join(root, 'release-first'), '')
      await vi.waitFor(
        async () => {
          const view = await manager.getSession(session)
          expect(view.catchingUp).toBeUndefined()
          expect(view.activeTurnId).toBeNull()
        },
        { timeout: 10000 }
      )
      await expect(
        manager.send({
          ...session,
          queue: false,
          prompt: 'wake',
          commandId: 'wake'
        })
      ).resolves.toBe('queued')
      const image = { type: 'localImage', path }
      const imageWrites = async () =>
        (await writes(root)).filter(
          frame =>
            frame.method === 'turn/start' &&
            Array.isArray(frame.params?.input) &&
            frame.params.input.some(
              item => item.type === image.type && item.path === path
            )
        )
      await vi.waitFor(
        async () => {
          const deliveries = await imageWrites()
          expect(deliveries).toHaveLength(1)
          expect(deliveries[0]?.params?.input).toEqual([
            image,
            { type: 'text', text: 'wake', text_elements: [] }
          ])
        },
        { timeout: 10000 }
      )
      await manager.send(message)
      expect(await imageWrites()).toHaveLength(1)
      const history: unknown[] = []
      await manager.read(session, e => {
        history.push(e)
      })
      expect(history).toContainEqual(
        expect.objectContaining({ type: 'message.user', images: [{ path }] })
      )
      expect(JSON.stringify(history)).not.toContain(
        Buffer.from('queued image').toString('base64')
      )
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'an unsupported provider refuses images before a session is saved',
  async () => {
    const { root, options, manager: initial } = await setup()
    await initial.detach()
    const provider = options.providers[0]!
    const { images: _images, ...support } = provider.support
    const manager = await createSessionManagerForKeeper({
      ...options,
      providers: [{ ...provider, support }]
    })
    try {
      await expect(
        manager.startSession({
          sessionId: 'unsupported',
          provider: 'codex',
          model: 'fixture',
          folder: root,
          prompt: '',
          images: [{ data: 'eA==', mediaType: 'image/png' }]
        })
      ).rejects.toMatchObject({
        kind: 'unsupported-by-provider',
        provider: 'codex',
        capability: 'images'
      })
      expect(await manager.listSessions()).toEqual([])
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'an image from an agent waits rather than steering a provider without image steer support',
  async () => {
    const { root, manager } = await setup()
    const session = { sessionId: 'busy-session' }
    try {
      await writeFile(join(root, 'release-first'), '')
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(
        async () =>
          expect(
            (await manager.getSession(session)).activeTurnId
          ).not.toBeNull(),
        { timeout: 10000 }
      )
      const message = {
        ...session,
        prompt: '',
        images: [{ data: 'aGVsbG8=', mediaType: 'image/png' }],
        queue: true,
        commandId: 'busy-image'
      }
      expect(await manager.send(message)).toBe('queued')
      expect(
        (await writes(root)).filter(x => x.method === 'turn/steer')
      ).toHaveLength(0)
      expect(
        (await writes(root)).filter(x => x.id === 'command/busy-image/0')
      ).toHaveLength(0)
      await manager.stop({ ...session, commandId: 'stop' })
      await manager.send({
        queue: false,
        ...session,
        prompt: 'wake',
        commandId: 'wake'
      })
      await vi.waitFor(
        async () =>
          expect(
            (await writes(root)).filter(x => x.id === 'command/busy-image/0')
          ).toHaveLength(1),
        { timeout: 10000 }
      )
      const history: unknown[] = []
      await manager.read(session, e => {
        history.push(e)
      })
      expect(history).toContainEqual(
        expect.objectContaining({
          type: 'message.user',
          images: message.images
        })
      )
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'startSession sends an image without text',
  async () => {
    const { root, manager } = await setup()
    try {
      await writeFile(join(root, 'finish-first'), '')
      await writeFile(join(root, 'release-first'), '')
      const input = {
        sessionId: 'image-first',
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: '',
        commandId: 'first',
        images: [{ data: 'aGVsbG8=', mediaType: 'image/png' }]
      }
      await manager.startSession(input)
      await vi.waitFor(
        async () =>
          expect(
            (await writes(root)).filter(x => x.id === 'command/first/0')
          ).toHaveLength(1),
        { timeout: 10000 }
      )
      expect(
        (await writes(root)).find(x => x.id === 'command/first/0')?.params
          ?.probeImages
      ).toEqual(input.images)
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'an image steer and its Codex echo produce one user message',
  async () => {
    const { root, manager } = await setup(true)
    const session = { sessionId: 'steer-image' }
    try {
      await writeFile(join(root, 'release-first'), '')
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(
        async () =>
          expect(
            (await manager.getSession(session)).activeTurnId
          ).not.toBeNull(),
        { timeout: 10000 }
      )
      const images = [{ data: 'aGVsbG8=', mediaType: 'image/png' }]
      expect(
        await manager.send({
          queue: false,
          ...session,
          prompt: 'look',
          images,
          commandId: 'steer-image'
        })
      ).toBe('steered')
      const events: Array<{
        type: string
        messageId?: string
        images?: unknown
      }> = []
      await vi.waitFor(
        async () => {
          events.length = 0
          await manager.read(session, e => {
            events.push(e)
          })
          expect(
            events.filter(
              e => e.type === 'message.user' && e.messageId === 'steer-image'
            )
          ).toHaveLength(1)
        },
        { timeout: 10000 }
      )
      expect(
        events.find(
          e => e.type === 'message.user' && e.messageId === 'steer-image'
        )?.images
      ).toEqual(images)
      const frame = (await writes(root)).find(x => x.method === 'turn/steer')
      expect(frame?.params?.input).toContainEqual({
        type: 'image',
        url: 'data:image/png;base64,aGVsbG8='
      })
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'an act-now image waits for the turn when image steering is unavailable',
  async () => {
    const { root, manager } = await setup()
    const session = { sessionId: 'act-now-wait' }
    try {
      await writeFile(join(root, 'release-first'), '')
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(
        async () =>
          expect(
            (await manager.getSession(session)).activeTurnId
          ).not.toBeNull(),
        { timeout: 10000 }
      )
      const admitted = Promise.withResolvers<void>()
      const originalAppend = DurableSessionStore.prototype.appendHistory
      const spy = vi
        .spyOn(DurableSessionStore.prototype, 'appendHistory')
        .mockImplementation(function (
          this: ReturnType<typeof DurableSessionStore.open>,
          id,
          entries
        ) {
          const result = originalAppend.call(this, id, entries)
          if (JSON.stringify(entries).includes('"commandId":"act-now-image"'))
            admitted.resolve()
          return result
        })
      const sending = manager.send({
        queue: false,
        ...session,
        prompt: '',
        images: [{ data: 'eA==', mediaType: 'image/png' }],
        commandId: 'act-now-image'
      })
      await admitted.promise
      spy.mockRestore()
      expect(
        (await writes(root)).filter(
          x => x.method === 'turn/steer' || x.id === 'command/act-now-image/0'
        )
      ).toHaveLength(0)
      await writeFile(join(root, 'finish-later'), '')
      await sending
      // Keeper has the message; the harness may still have to read it.
      await vi.waitFor(
        async () =>
          expect(
            (await writes(root)).filter(x => x.id === 'command/act-now-image/0')
          ).toHaveLength(1),
        { timeout: 10000 }
      )
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)
