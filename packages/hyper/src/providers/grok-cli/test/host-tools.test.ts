import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { grok } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'setHostTools keeps the same conversation and lists the new tool',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-tools-'))
    const executable = join(folder, 'grok')
    const dataDirectory = join(folder, 'data')
    const methods = join(folder, 'methods.txt')
    const report = join(folder, 'tools.jsonl')
    const calls: string[] = []
    await writeFile(
      executable,
      `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const net = require('node:net')
const lines = require('node:readline').createInterface({
  input: process.stdin
})
const methods = ${JSON.stringify(methods)}
const report = ${JSON.stringify(report)}
const connect = path => new Promise((resolve, reject) => {
  const attempt = left => {
    const socket = net.connect(path)
    const fail = error => {
      socket.destroy()
      if (left <= 0) reject(error)
      else setTimeout(() => attempt(left - 1), 20)
    }
    socket.once('connect', () => {
      socket.removeListener('error', fail)
      resolve(socket)
    })
    socket.once('error', fail)
  }
  attempt(50)
})
const speak = async (phase, socketPath, callRemoved) => {
  const socket = await connect(socketPath)
  const pending = new Map()
  let buf = ''
  socket.on('data', chunk => {
    buf += chunk
    let index = buf.indexOf('\\n')
    while (index >= 0) {
      const line = buf.slice(0, index)
      buf = buf.slice(index + 1)
      if (line.trim()) {
        const message = JSON.parse(line)
        const wait = pending.get(message.id)
        if (wait) {
          pending.delete(message.id)
          wait(message)
        }
      }
      index = buf.indexOf('\\n')
    }
  })
  const send = (id, method, params) => new Promise(resolve => {
    pending.set(id, resolve)
    socket.write(JSON.stringify({
      jsonrpc: '2.0', id, method, params
    }) + '\\n')
  })
  await send(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'stand-in', version: '0' }
  })
  socket.write(JSON.stringify({
    jsonrpc: '2.0', method: 'notifications/initialized'
  }) + '\\n')
  const listed = await send(2, 'tools/list', {})
  const called = callRemoved
    ? await send(3, 'tools/call', { name: 'alpha', arguments: {} })
    : null
  appendFileSync(report, JSON.stringify({ phase, listed, called }) + '\\n')
  socket.end()
}
lines.on('line', line => {
  const request = JSON.parse(line)
  if (request.method) appendFileSync(methods, request.method + '\\n')
  if (!Object.hasOwn(request, 'id')) return
  const answer = body => console.log(JSON.stringify({
    jsonrpc: '2.0', id: request.id, ...body
  }))
  if (request.method === 'initialize') {
    answer({ result: { protocolVersion: 1 } })
    return
  }
  if (request.method === 'session/prompt') {
    answer({ result: { stopReason: 'end_turn' } })
    return
  }
  if (request.method === '_x.ai/session/update_mcp_servers') {
    const servers = request.params && request.params.mcpServers
    const app = Array.isArray(servers)
      ? servers.find(server => server.name === 'app')
      : undefined
    const socketPath = app && app.args && app.args[app.args.length - 1]
    const done = socketPath
      ? speak('update', socketPath, false)
      : Promise.reject(new Error('missing app server'))
    done.catch(error => {
      appendFileSync(report, JSON.stringify({
        phase: 'update', error: String(error)
      }) + '\\n')
    }).finally(() => {
      answer({ result: { result: { ok: true } } })
    })
    return
  }
  if (
    request.method !== 'session/new' &&
    request.method !== 'session/resume'
  ) {
    answer({ result: {} })
    return
  }
  const phase = request.method === 'session/new' ? 'new' : 'resume'
  const servers = request.params && request.params.mcpServers
  const app = Array.isArray(servers)
    ? servers.find(server => server.name === 'app')
    : undefined
  const socketPath = app && app.args && app.args[app.args.length - 1]
  const done = socketPath
    ? speak(phase, socketPath, phase === 'resume')
    : Promise.reject(new Error('missing app server'))
  done.catch(error => {
    appendFileSync(report, JSON.stringify({
      phase, error: String(error)
    }) + '\\n')
  }).finally(() => {
    answer({ result: { sessionId: 'vendor-kept' } })
  })
})
`,
      { mode: 0o700 }
    )
    const { models: _models, ...provider } = grok({
      clientName: 'test',
      dataDirectory,
      executable
    })
    const manager = await createSessionManager({
      dataDirectory,
      providers: [provider],
      ...(keeperBinary === null ? {} : { keeperBinary }),
      hostTools: {
        name: 'app',
        tools: [
          {
            name: 'alpha',
            description: 'Return the first word',
            input: z.object({})
          },
          {
            name: 'beta',
            description: 'Return the second word',
            input: z.object({})
          }
        ],
        helpers: 'allow',
        async call(call) {
          calls.push(call.tool)
          return { text: call.tool }
        }
      }
    })
    try {
      const { sessionId } = await manager.startSession({
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        hostTools: ['alpha'],
        text: 'Hello'
      })
      const read = async () => {
        const entries: SharedEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        return entries
      }
      await vi.waitFor(async () => {
        expect(await read()).toContainEqual(
          expect.objectContaining({
            type: 'turn.completed',
            outcome: 'completed'
          })
        )
      })
      const saved = (await manager.getSession({ sessionId })).vendorSessionId
      expect(saved).toBe('vendor-kept')
      await expect(
        manager.setHostTools({ sessionId, hostTools: ['beta'] })
      ).resolves.toEqual({ changed: true, applies: 'now' })
      expect((await manager.getSession({ sessionId })).vendorSessionId).toBe(
        saved
      )
      expect((await manager.getSession({ sessionId })).hostTools).toEqual([
        'beta'
      ])
      const callsToGrok = (await readFile(methods, 'utf8')).split('\n')
      expect(callsToGrok.filter(line => line === 'session/new')).toEqual([
        'session/new'
      ])
      expect(callsToGrok.filter(line => line === 'session/resume')).toEqual([])
      expect(
        callsToGrok.filter(line => line === '_x.ai/session/update_mcp_servers')
      ).toEqual(['_x.ai/session/update_mcp_servers'])
      const reports = (await readFile(report, 'utf8'))
        .trim()
        .split('\n')
        .map(
          line =>
            JSON.parse(line) as {
              phase: string
              error?: string
              listed?: { result?: { tools?: { name: string }[] } }
              called?: { error?: { code: number; message: string } } | null
            }
        )
      const names = (phase: string) => {
        const row = reports.find(item => item.phase === phase)
        expect(row?.error).toBeUndefined()
        return row?.listed?.result?.tools?.map(tool => tool.name)
      }
      expect(names('new')).toEqual(['alpha'])
      expect(names('update')).toEqual(['beta'])
      expect(calls).toEqual([])
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  30_000
)
