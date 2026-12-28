// Protocol envelopes and selected text frames from each provider's recordings.
// Gates, IDs and the tool requests are synthetic so every run cuts at the same point.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [provider, source, root, relaySpec, scenario] = process.argv.slice(2)
const toolReplay = scenario.startsWith('tools-replay')
const resumedReplay = scenario === 'tools-replay-resumed'
const replayThisProcess =
  !resumedReplay || existsSync(join(root, 'restart-marker'))
let promptNumber = 0
const read = path =>
  readFileSync(join(source, provider, 'test/fixtures', path), 'utf8')
const json = path => JSON.parse(read(path))
const capture = path =>
  read(path)
    .trim()
    .split('\n')
    .map(JSON.parse)
    .flatMap(row => {
      if (row.dir !== 'in') return []
      if (row.line) return [JSON.parse(row.line)]
      return Buffer.from(row.bytes, 'base64')
        .toString()
        .trim()
        .split('\n')
        .map(JSON.parse)
    })
const send = frame => console.log(JSON.stringify(frame))
const result = (id, value) => send({ jsonrpc: '2.0', id, result: value })
const message = value => send({ kind: 'message', message: value })
const gate = async name => {
  const path = join(root, name)
  await new Promise(resolve => {
    const timer = setInterval(() => {
      if (!existsSync(path)) return
      clearInterval(timer)
      resolve()
    }, 20)
  })
}

const lines = createInterface({ input: process.stdin })
const replies = new Map()
let servers = JSON.parse(relaySpec)
const rpc = async (id, emit) => {
  const reply = Promise.withResolvers()
  replies.set(id, reply.resolve)
  emit()
  const frame = await reply.promise
  replies.delete(id)
  if (frame.error) throw new Error(JSON.stringify(frame.error))
  return frame
}

async function relayTool(label) {
  const server = servers.find(entry => entry.name === 'hyper_host_tools')
  if (!server) throw new Error('Missing old MCP tool launch entry')
  const relay = spawn(server.command, server.args, {
    env: {
      ...process.env,
      ...Object.fromEntries(server.env.map(({ name, value }) => [name, value]))
    },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  const responses = createInterface({ input: relay.stdout })[
    Symbol.asyncIterator
  ]()
  try {
    for (const [id, method, params] of [
      [
        1,
        'initialize',
        {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'cross-build', version: '1' }
        }
      ],
      [
        2,
        'tools/call',
        {
          name: toolReplay && promptNumber > 1 ? 'cross_other' : 'cross_echo',
          arguments: { label }
        }
      ]
    ]) {
      relay.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
      )
      const response = JSON.parse((await responses.next()).value)
      if (response.error) throw new Error(JSON.stringify(response.error))
      if (id === 2 && toolReplay && replayThisProcess && promptNumber === 1) {
        recordReply('first-tool', response.result)
        appendFileSync(join(root, 'first-tool-done'), 'done')
        void (async () => {
          for await (const line of responses) {
            const extra = JSON.parse(line)
            if (extra.id === 2) recordReply('duplicate-tool', extra)
          }
        })()
        await gate('finish')
      }
      if (id === 2 && label === 'open-tool')
        recordReply('tool', response.result)
      else if (id === 2 && response.result.content[0].text !== label)
        throw new Error('Wrong host-tool answer')
    }
  } finally {
    relay.stdin.end()
  }
}

const acp = provider === 'grok-cli' || provider === 'antigravity'
const captured =
  provider === 'codex'
    ? capture('01-new-thread.jsonl')
    : provider === 'cursor'
      ? capture('real-tool-turn.jsonl')
      : provider === 'grok-cli'
        ? capture('helper-one.jsonl')
        : []
const claudeUsage =
  provider === 'claude' ? json('projection/usage.json').frames : []
const threadId = 'cross-build-thread'
const recordReply = (type, body) =>
  appendFileSync(
    join(root, 'replies.jsonl'),
    JSON.stringify({ type, body }) + '\n'
  )

const sdk = provider === 'claude' || provider === 'cursor'
const callback = (id, name, input) =>
  rpc(id, () => send({ kind: 'callback', id, name, input }))
const disposition = (id, name) =>
  send({ kind: 'callback-disposition', id, name, status: 'accepted' })

async function openTool() {
  if (!sdk) return relayTool('open-tool')
  const args = { label: 'open-tool' }
  const reply = await callback(
    'open-tool',
    'host-tool',
    provider === 'claude'
      ? { name: 'cross_echo', arguments: args }
      : { tool: 'cross_echo', toolCallId: 'open-tool', input: args }
  )
  recordReply('tool', reply)
  disposition('open-tool', 'host-tool')
}

async function approval(turnId) {
  const id = sdk ? 'approval-callback' : 90
  let reply
  if (sdk) {
    reply = await callback(id, 'fixture approval', {})
    disposition(id, 'fixture approval')
  } else if (provider === 'codex') {
    const recorded = capture('02-command-approval.jsonl').find(
      frame => frame.method === 'item/commandExecution/requestApproval'
    )
    reply = await rpc(id, () =>
      send({
        ...recorded,
        id,
        params: { ...recorded.params, turnId, threadId }
      })
    )
    send({ method: 'serverRequest/resolved', params: { requestId: id } })
  } else {
    reply = await rpc(id, () =>
      send({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: threadId,
          toolCall: {
            toolCallId: 'approval-tool',
            kind: 'execute',
            title: 'Read fixture',
            rawInput: { command: 'pwd', CommandLine: 'pwd' }
          },
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' }
          ]
        }
      })
    )
  }
  recordReply('approval', reply.result)
}

const handover = turnId => Promise.all([openTool(), approval(turnId)])
async function turn(request) {
  const index = ++promptNumber
  const label = 'tool-' + index
  if (scenario === 'pending-handoff')
    appendFileSync(
      join(root, 'handoff-prompts.jsonl'),
      JSON.stringify(request.text) + '\n'
    )
  if (provider === 'codex') {
    const started = captured.find(frame => frame.method === 'turn/started')
    const item = captured.find(
      frame =>
        frame.method === 'item/started' &&
        frame.params.item.type === 'agentMessage'
    )
    const deltas = captured.filter(
      frame => frame.method === 'item/agentMessage/delta'
    )
    const finished = captured.find(frame => frame.method === 'turn/completed')
    const turnId = 'vendor-turn-' + index
    const mapped = frame =>
      JSON.parse(
        JSON.stringify(frame)
          .replaceAll(started.params.threadId, threadId)
          .replaceAll(started.params.turn.id, turnId)
          .replaceAll(item.params.item.id, 'item-' + index)
      )
    result(request.id, { turn: mapped(started).params.turn })
    send(mapped(started))
    send(mapped(item))
    send(mapped(deltas[0]))
    if (index === 2 && scenario === 'requests') await handover(turnId)
    if (scenario !== 'codex-collision') await relayTool(label)
    if (scenario === 'disposition' && index === 2)
      appendFileSync(join(root, 'tool-2-answered'), 'done')
    if (
      index === 2 ||
      (index === 1 &&
        (scenario === 'first-turn' || scenario === 'codex-collision'))
    )
      await gate('finish')
    for (const frame of deltas.slice(1)) send(mapped(frame))
    send(mapped(finished))
  } else if (provider === 'claude' || provider === 'cursor') {
    const claude = provider === 'claude'
    const callback = {
      kind: 'callback',
      name: 'host-tool',
      id: label,
      input: claude
        ? {
            name: toolReplay && index > 1 ? 'cross_other' : 'cross_echo',
            arguments: { label },
            _meta: { 'claudecode/toolUseId': label }
          }
        : {
            tool: toolReplay && index > 1 ? 'cross_other' : 'cross_echo',
            toolCallId: label,
            input: { label }
          }
    }
    const text = claude
      ? structuredClone(claudeUsage[0])
      : captured.find(frame => frame.update?.type === 'text-delta')
    if (claude) {
      text.message.uuid = label
      text.message.message.id = label
    }
    send(text)
    if (index === 2 && scenario === 'requests') await handover()
    const toolCall = {
      type: 'mcp',
      args: {
        providerIdentifier: 'custom-user-tools',
        toolName: toolReplay && index > 1 ? 'cross_other' : 'cross_echo',
        args: { label }
      }
    }
    const toolUpdate = (type, toolCall) =>
      send({ kind: 'delta', update: { type, callId: label, toolCall } })
    let heldReply
    if (scenario === 'tools-replay-held' && claude && index === 1) {
      heldReply = rpc(label, () => send(callback))
      appendFileSync(join(root, 'first-tool-recorded'), 'recorded')
      await gate('reveal-tool')
    }
    if (claude)
      message({
        type: 'assistant',
        uuid: label + '-call',
        message: {
          id: label + '-call',
          content: [
            {
              type: 'tool_use',
              id: label,
              name:
                toolReplay && index > 1
                  ? 'mcp__hyper__cross_other'
                  : 'mcp__hyper__cross_echo',
              input: { label }
            }
          ]
        }
      })
    else toolUpdate('tool-call-started', toolCall)
    const toolReply = await (heldReply ?? rpc(label, () => send(callback)))
    if (scenario === 'disposition' && index === 2)
      appendFileSync(join(root, 'tool-2-answered'), 'done')
    if (toolReplay && replayThisProcess && index === 1) {
      recordReply('first-tool', toolReply.result)
      appendFileSync(join(root, 'first-tool-done'), 'done')
    }
    if (!claude)
      toolUpdate('tool-call-completed', {
        ...toolCall,
        result: {
          status: 'success',
          value: { content: [{ type: 'text', text: label }] }
        }
      })
    if (claude) {
      send({
        kind: 'callback-disposition',
        id: label,
        name: 'host-tool',
        status: 'accepted'
      })
      message({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: label, content: label }]
        }
      })
    }
    if (index === 2 || (toolReplay && replayThisProcess && index === 1))
      await gate('finish')
    if (toolReplay && replayThisProcess && !claude && index === 1) {
      const late = await rpc('alpha-late', () =>
        send({
          kind: 'callback',
          name: 'host-tool',
          id: 'alpha-late',
          input: {
            tool: 'cross_echo',
            toolCallId: 'alpha-late',
            input: { label: 'alpha-late' }
          }
        })
      )
      recordReply('cursor-alpha-late', late)
      if (late.failed || late.text !== 'alpha-late')
        throw new Error(`Late alpha failed: ${JSON.stringify(late)}`)
    }
    send(
      claude
        ? claudeUsage.at(-1)
        : captured.find(frame => frame.kind === 'turn-finished')
    )
    if (scenario === 'wake' && index === 1) {
      const wake = json('own-turn.json')
      for (const frame of wake.before) message(frame)
      await gate('finish')
      for (const frame of wake.after) message(frame)
    }
  } else if (acp) {
    const update = captured.find(
      frame =>
        frame.params?.update?.sessionUpdate === 'agent_message_chunk' &&
        !frame.params?.update?._meta?.helperId
    )?.params.update
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: threadId,
        update: {
          ...update,
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'cross-build' }
        }
      }
    })
    if (index === 2 && scenario === 'requests') await handover()
    if (index === 2 && scenario === 'helper-wake') {
      const relevant = captured
        .filter(frame => {
          const params = frame.params
          return (
            ['subagent_spawned', 'subagent_finished'].includes(
              params?.update?.sessionUpdate
            ) ||
            (params?._meta?.promptId?.startsWith('subagent-completed-') &&
              params.update?.sessionUpdate === 'agent_message_chunk') ||
            (params?.update?.sessionUpdate === 'turn_completed' &&
              params.update.prompt_id?.startsWith('subagent-completed-'))
          )
        })
        .map(frame => ({
          ...frame,
          params: { ...frame.params, sessionId: threadId }
        }))
      const cut =
        relevant.findIndex(frame =>
          frame.params._meta?.promptId?.startsWith('subagent-completed-')
        ) + 1
      if (cut === 0 || cut === relevant.length)
        throw new Error('Missing split helper wake in Grok recording')
      for (const frame of relevant.slice(0, cut)) send(frame)
      await gate('finish')
      for (const frame of relevant.slice(cut)) send(frame)
    }
    await relayTool(label)
    if (scenario === 'disposition' && index === 2)
      appendFileSync(join(root, 'tool-2-answered'), 'done')
    if (index === 2) await gate('finish')
    result(request.id, { stopReason: 'end_turn' })
  }
}

lines.on('line', line => {
  const frame = JSON.parse(line)
  if (
    toolReplay &&
    (frame.kind === 'callback-result' || frame.kind === 'tool-result') &&
    frame.id === 'tool-1'
  )
    recordReply('callback-wire', frame)
  if (replies.has(frame.id) && !frame.method) {
    replies.get(frame.id)(frame)
    if (frame.id === 90 || frame.id === 'approval-callback')
      replies.set(frame.id, duplicate =>
        recordReply('approval', duplicate.result)
      )
    return
  }
  if (
    scenario === 'disposition' &&
    (frame.kind === 'steer' ||
      frame.route === 'steer' ||
      frame.method === 'turn/steer' ||
      frame.method === '_x.ai/interject')
  ) {
    appendFileSync(join(root, 'steer-writes'), 'steer\n')
    void gate('accept-steer').then(() => {
      if (provider === 'claude') {
        message({
          type: 'command_lifecycle',
          command_uuid: frame.message.uuid,
          state: 'queued'
        })
        message(frame.message)
      } else if (provider === 'cursor') {
        send({
          kind: 'steer-result',
          commandId: frame.commandId,
          outcome: 'accepted'
        })
      } else if (provider === 'grok-cli') {
        result(frame.id, { status: 'queued' })
        send({
          jsonrpc: '2.0',
          method: '_x.ai/session/interjection',
          params: { sessionId: threadId, text: frame.params.text }
        })
      } else {
        result(frame.id, { turnId: 'vendor-turn-2' })
        send({
          method: 'item/completed',
          params: {
            threadId,
            turnId: 'vendor-turn-2',
            item: {
              type: 'userMessage',
              id: 'steer-echo',
              clientId: frame.params.clientUserMessageId,
              content: frame.params.input
            }
          }
        })
      }
    })
    return
  }
  if (frame.kind === 'start') {
    send({ kind: 'started' })
    message({ type: 'system', subtype: 'init', session_id: threadId })
  } else if (frame.kind === 'set-host-tools')
    send({ kind: 'host-tools-result', id: frame.id, status: 'applied' })
  else if (frame.kind === 'open') send({ kind: 'opened', agentId: threadId })
  else if (frame.kind === 'end-work') send({ kind: 'work-ended' })
  else if (
    frame.kind === 'input' ||
    frame.kind === 'prompt' ||
    ['turn/start', 'session/prompt'].includes(frame.method)
  ) {
    void turn(frame).catch(error => {
      console.error(error)
      process.exitCode = 1
      lines.close()
      process.stdin.destroy()
    })
  } else if (frame.kind === 'steer')
    send({
      kind: 'steer-result',
      commandId: frame.commandId,
      outcome: 'missed'
    })
  else if (frame.method === 'turn/steer')
    send({
      id: frame.id,
      error: { code: -32602, message: 'This fixture did not take the steer.' }
    })
  else if (frame.method === 'config/read') result(frame.id, { config: {} })
  else if (frame.method === 'experimentalFeature/list')
    result(frame.id, {
      data: [{ name: 'mcp_tool_list_changed', enabled: true }],
      nextCursor: null
    })
  else if (
    frame.method === 'thread/start' ||
    frame.method === 'thread/resume'
  ) {
    if (scenario === 'codex-collision') {
      const server = frame.params.config['mcp_servers.hyper_host_tools']
      if (!server) throw new Error('The app MCP server was not passed to Codex')
      const response = spawnSync(server.command, server.args, {
        encoding: 'utf8',
        input:
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n'
      })
      const tools = JSON.parse(response.stdout).result.tools
      if (response.status !== 0 || tools[0]?.name !== 'app_only')
        throw new Error('The app MCP server did not work')
      appendFileSync(join(root, 'app-server-worked'), frame.method + '\n')
    }
    result(frame.id, { thread: { id: threadId } })
  } else if (frame.method === 'session/load') {
    servers = frame.params.mcpServers
    result(frame.id, {})
  } else if (frame.method === '_x.ai/session/update_mcp_servers') {
    servers = frame.params.mcpServers
    result(frame.id, { result: { ok: true } })
  } else if (frame.method === 'session/new') {
    servers = frame.params.mcpServers
    result(frame.id, {
      ...(provider === 'antigravity' ? json('session-new.json') : {}),
      sessionId: threadId
    })
  } else if (frame.method === 'session/resume') {
    servers = frame.params.mcpServers
    result(frame.id, { sessionId: frame.params.sessionId ?? threadId })
  } else if (frame.method === 'initialize') {
    if (provider === 'codex' || provider === 'grok-cli')
      appendFileSync(join(root, 'initialize-count'), 'initialize\n')
    result(
      frame.id,
      provider === 'grok-cli' ? captured[0].result : { protocolVersion: 1 }
    )
  } else if (frame.id !== undefined) result(frame.id, {})
})
