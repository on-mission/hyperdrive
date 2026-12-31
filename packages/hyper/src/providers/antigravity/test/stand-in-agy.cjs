// Offline stand-in for `agy acp`, for running the provider and the standard
// suite without a live account. It is NOT a model. It answers the ACP frames
// the provider sends in the shapes agy returns, and follows directives in the
// prompt:
//   Remember X.                      stores X for the session
//   What word ... / first word       answers with the first stored word
//   Reply with only X                answers X
//   sleep N; echo W                  a shell tool call that finishes after N seconds
//   rm -f F                          a shell tool call that asks permission first
//   <server> ... <tool>              calls that MCP tool on that server, from the
//                                    mcpServers the provider sent
//   PERMISSION / HOLD                a permission request, or a prompt held until a
//                                    later prompt answers it
// Anything else is echoed. A session's appended system prompt is added to every
// reply. What this proves is the provider's plumbing, never what a model does.
const readline = require('node:readline')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')

// A session's remembered words are kept on disk, as agy keeps a conversation,
// so a session resumed in a new process still knows them.
const memoryDir = path.join(os.tmpdir(), 'agy-stand-in')
const memoryFile = id =>
  path.join(memoryDir, `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
const wordsOf = id => {
  try {
    return JSON.parse(fs.readFileSync(memoryFile(id), 'utf8'))
  } catch {
    return []
  }
}
const saveWords = session => {
  fs.mkdirSync(memoryDir, { recursive: true })
  fs.writeFileSync(memoryFile(session.id), JSON.stringify(session.words))
}

// `agy --version` answers the way agy 1.5 does, so the install check passes.
if (process.argv.includes('--version')) {
  process.stdout.write('agy 1.5.29\n')
  process.exit(0)
}
// A status or catalogue probe deletes the session/new it just opened.
if (process.argv[2] === 'conversations' && process.argv[3] === 'clean') {
  const id = process.argv.at(-1)
  if (process.argv.includes('--help')) {
    process.stdout.write('Usage: conversations clean [id...]\n')
    process.exit(0)
  }
  if (process.argv.includes('--dry-run')) {
    process.stdout.write(
      [
        'Matched 1 conversation(s) to delete (416.0 KB on disk):',
        '  ID                                    SIZE      MODIFIED    ROLE  TITLE',
        `  ${id}  416.0 KB  2026-12-29  main  (untitled)`,
        '',
        'Dry run only; no changes made.',
        ''
      ].join('\n')
    )
    process.exit(0)
  }
  if (process.argv.includes('--yes')) process.exit(0)
  process.exit(1)
}
// The session/new result a real agy gives, minus the account and session ids.
const realSessionNew = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'session-new.json'), 'utf8')
)

const log = line => {
  if (process.env.STAND_IN_LOG)
    fs.appendFileSync(
      process.env.STAND_IN_LOG,
      `${new Date().toISOString()} ${line}\n`
    )
}
const emit = frame => {
  log(`out ${JSON.stringify(frame).slice(0, 300)}`)
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}
/** Sessions by id: stored words, appended prompt, MCP servers and the open turn. */
const sessions = new Map()
/** Permission requests we sent, waiting for the answer: resolves to allow or reject. */
const waiting = new Map()
/** Prompts held until a later prompt answers them. */
const held = new Map()
const children = []
process.on('exit', () => {
  for (const child of children) child.kill()
})

const newSession = (id, words = wordsOf(id), cwd = process.cwd()) => ({
  id,
  cwd,
  words: [...words],
  append: null,
  servers: [],
  open: new Set(),
  ask: null
})

const sessionNamed = id => {
  let session = sessions.get(id)
  if (session === undefined) {
    session = newSession(id)
    sessions.set(id, session)
  }
  return session
}

const appendFrom = params => {
  const append = params?._meta?.antigravity?.systemPrompt?.append
  return typeof append === 'string' && append.length > 0 ? append : null
}

/** Starts each MCP server the provider sent, and speaks MCP to it over stdio. */
const serversFrom = entries =>
  (entries ?? []).map(entry => {
    const env = Object.fromEntries(
      (entry.env ?? []).map(pair => [pair.name, pair.value])
    )
    const child = spawn(entry.command, entry.args ?? [], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'ignore']
    })
    children.push(child)
    let nextId = 0
    const pending = new Map()
    let buffer = ''
    child.stdout.on('data', chunk => {
      buffer += chunk
      let at = buffer.indexOf('\n')
      while (at >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        if (line.trim() !== '') {
          const message = JSON.parse(line)
          if (message.id !== undefined && pending.has(message.id)) {
            pending.get(message.id)(message)
            pending.delete(message.id)
          }
        }
        at = buffer.indexOf('\n')
      }
    })
    child.on('error', () => {})
    const request = (method, params) =>
      new Promise(resolve => {
        nextId += 1
        pending.set(nextId, resolve)
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params })}\n`
        )
      })
    const tools = (async () => {
      await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'agy-stand-in', version: '1.0.0' }
      })
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      )
      const listed = await request('tools/list', {})
      return listed.result?.tools ?? []
    })()
    return { name: entry.name, request, tools }
  })

/** Calls one MCP tool and returns its first text. */
const callTool = async (server, tool) => {
  const response = await server.request('tools/call', {
    name: tool,
    arguments: {}
  })
  return response.result?.content?.[0]?.text ?? ''
}

const textUpdate = (session, text) => {
  const half = Math.ceil(text.length / 2)
  for (const chunk of [text.slice(0, half), text.slice(half)].filter(Boolean))
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: session.id,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: chunk }
        }
      }
    })
}

const toolUpdate = (session, update) =>
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: session.id, update }
  })

/** Ends a turn: the reply text (with the appended prompt), then agy's stop reason. */
const finish = (session, id, text, stopReason) => {
  const suffix = session.append === null ? '' : ` ${session.append}`
  textUpdate(session, `${text}${suffix}`)
  // Fixed numbers, as agy reports them: the occupancy, and this prompt's usage.
  emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: session.id,
      update: { sessionUpdate: 'usage_update', used: 1200, size: 200000 }
    }
  })
  emit({
    jsonrpc: '2.0',
    id,
    result: {
      stopReason,
      usage: {
        inputTokens: 1000,
        outputTokens: 20,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 1020
      }
    }
  })
}

/** Asks for one permission, and resolves to `allow` or `reject` when the consumer answers. */
const askPermission = (session, toolCallId, command) => {
  const permissionId = `perm-${toolCallId}`
  emit({
    jsonrpc: '2.0',
    id: permissionId,
    method: 'session/request_permission',
    params: {
      sessionId: session.id,
      toolCall: {
        toolCallId,
        kind: 'execute',
        title: 'Run a command',
        rawInput: { CommandLine: command }
      },
      options: [
        { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Deny' }
      ]
    }
  })
  return new Promise(resolve => waiting.set(permissionId, resolve))
}

/** Runs one prompt's directives in order, then ends the turn. */
const runTurn = async (session, request) => {
  const text = request.params.prompt.map(block => block.text).join('')
  const turn = { cancelled: false, wake: [] }
  session.open.add(turn)
  let calls = 0
  const nextCall = () => {
    calls += 1
    return `${request.id}-call-${calls}`
  }
  const cancelled = () => turn.cancelled

  // An answer to the question this turn is held on: agy closes the ask and goes on.
  if (session.ask !== null) {
    const ask = session.ask
    session.ask = null
    toolUpdate(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId: ask,
      name: 'ask_question',
      status: 'in_progress',
      kind: 'other'
    })
    toolUpdate(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId: ask,
      name: 'ask_question',
      status: 'completed',
      kind: 'other'
    })
    finish(session, request.id, `answered: ${text}`, 'end_turn')
    session.open.delete(turn)
    return
  }
  // ASK q1 | q2: agy asks a question with ask_question, shows its plain-text copy, and ends the prompt.
  const asking = /^ASK (.+)$/.exec(text)
  if (asking) {
    const questions = asking[1].split(' | ')
    const toolCallId = nextCall()
    toolUpdate(session, {
      sessionUpdate: 'tool_call',
      toolCallId,
      name: 'ask_question',
      kind: 'other',
      status: 'in_progress',
      args: {
        questions: questions.map(question => ({
          question,
          options: [],
          is_multi_select: false
        }))
      }
    })
    toolUpdate(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      name: 'ask_question',
      status: 'pending',
      kind: 'other'
    })
    textUpdate(session, questions.join('\n'))
    session.ask = toolCallId
    emit({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } })
    session.open.delete(turn)
    return
  }

  if (text.includes('PERMISSION')) {
    await askPermission(session, nextCall(), 'echo stand-in')
    finish(session, request.id, `permitted: ${text}`, 'end_turn')
    session.open.delete(turn)
    return
  }
  if (text.includes('HOLD')) {
    // The turn stays open until a later prompt answers it.
    held.set(request.id, { session, text, id: request.id, turn })
    return
  }

  const reply = []
  const remember = /Remember ([A-Za-z0-9_-]+)/.exec(text)
  if (remember) {
    session.words.push(remember[1])
    saveWords(session)
  }

  const shell = /sleep (\d+); echo ([A-Za-z0-9_-]+)/.exec(text)
  if (shell) {
    const toolCallId = nextCall()
    toolUpdate(session, {
      sessionUpdate: 'tool_call',
      toolCallId,
      kind: 'execute',
      name: 'run_command',
      title: 'Run a command',
      rawInput: { CommandLine: `sleep ${shell[1]}; echo ${shell[2]}` }
    })
    await new Promise(resolve => {
      const timer = setTimeout(resolve, Number(shell[1]) * 1000)
      turn.wake.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
    if (cancelled()) {
      toolUpdate(session, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'cancelled'
      })
      finish(session, request.id, '', 'cancelled')
      session.open.delete(turn)
      return
    }
    toolUpdate(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: `DONE-${shell[2]}` } }
      ]
    })
    reply.push('FINISHED')
  }

  const create = /create (\S+) containing exactly ([A-Za-z0-9_-]+)/.exec(text)
  if (create) {
    const toolCallId = nextCall()
    const file = path.join(session.cwd, create[1])
    toolUpdate(session, {
      sessionUpdate: 'tool_call',
      toolCallId,
      kind: 'edit',
      name: 'write_file',
      rawInput: { Path: file }
    })
    fs.writeFileSync(file, `${create[2]}\n`)
    toolUpdate(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      content: [
        { type: 'diff', path: file, oldText: null, newText: `${create[2]}\n` }
      ]
    })
  }
  const cat = /run cat ([\w-]+(?:\.\w+)?)/.exec(text)
  if (cat) {
    const toolCallId = nextCall()
    const output = fs.readFileSync(path.join(session.cwd, cat[1]), 'utf8')
    toolUpdate(session, {
      sessionUpdate: 'tool_call',
      toolCallId,
      kind: 'execute',
      name: 'run_command',
      rawInput: { CommandLine: `cat ${cat[1]}` }
    })
    toolUpdate(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: output } }]
    })
  }

  const rm = /rm -f ([^\s`.]+(?:\.[^\s`.]+)*)/.exec(text)
  if (rm) {
    const toolCallId = nextCall()
    toolUpdate(session, {
      sessionUpdate: 'tool_call',
      toolCallId,
      kind: 'execute',
      name: 'run_command',
      rawInput: { CommandLine: `rm -f ${rm[1]}` }
    })
    const outcome = await askPermission(session, toolCallId, `rm -f ${rm[1]}`)
    if (outcome === 'allow')
      fs.rmSync(path.join(session.cwd, rm[1]), { force: true })
    toolUpdate(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: outcome === 'allow' ? 'completed' : 'failed'
    })
    reply.push(outcome === 'allow' ? 'removed' : 'not removed')
  }

  for (const server of session.servers) {
    for (const tool of await server.tools) {
      if (!text.includes(server.name) || !text.includes(tool.name)) continue
      const toolCallId = nextCall()
      toolUpdate(session, {
        sessionUpdate: 'tool_call',
        toolCallId,
        kind: 'other',
        name: `mcp_${server.name}_${tool.name}`,
        title: tool.name,
        rawInput: {}
      })
      const output = await callTool(server, tool.name)
      toolUpdate(session, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: output } }]
      })
      reply.push(output)
    }
  }

  if (reply.length === 0) {
    const only = /reply with only (\S+?)[.\s]*$/i.exec(text)
    if (
      /what word|which word|first word/i.test(text) &&
      session.words.length > 0
    )
      reply.push(session.words[0])
    else if (only) reply.push(only[1])
    else if (remember) reply.push('OK')
    else reply.push(`stand-in reply to: ${text}`)
  }
  if (cancelled()) finish(session, request.id, '', 'cancelled')
  else finish(session, request.id, reply.join('\n'), 'end_turn')
  session.open.delete(turn)
}

const input = readline.createInterface({ input: process.stdin })
// When the agent's stdin closes, the agent is gone: stop its MCP servers too.
input.on('close', () => {
  for (const child of children) child.kill()
  process.exit(0)
})
input.on('line', line => {
  log(`in ${line.slice(0, 300)}`)
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  // An answer to a permission request we sent.
  if (request.method === undefined && request.id !== undefined) {
    const resolve = waiting.get(request.id)
    if (resolve !== undefined) {
      waiting.delete(request.id)
      resolve(
        request.result?.outcome?.optionId === 'allow' ? 'allow' : 'reject'
      )
    }
    return
  }
  if (request.id === undefined) {
    // session/cancel is a notification: it stops the open turn.
    if (request.method === 'session/cancel') {
      const session = sessions.get(request.params?.sessionId)
      // Every open turn of the session is cancelled, as agy cancels its prompts.
      for (const turn of session?.open ?? []) {
        turn.cancelled = true
        for (const wake of turn.wake.splice(0)) wake()
      }
      // A held prompt is cancelled too: agy ends it as cancelled.
      for (const [id, prompt] of held) {
        if (prompt.session !== session) continue
        held.delete(id)
        session.open.delete(prompt.turn)
        finish(session, prompt.id, '', 'cancelled')
      }
    }
    return
  }
  switch (request.method) {
    case 'initialize':
      emit({
        jsonrpc: '2.0',
        id: request.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            // STAND_IN_NO_RESUME=1 is an agy that only loads.
            sessionCapabilities: process.env.STAND_IN_NO_RESUME
              ? { fork: {} }
              : { fork: {}, resume: {} }
          },
          agentInfo: {
            name: 'Antigravity ACP Server (stand-in)',
            version: process.env.STAND_IN_VERSION || '1.6.0'
          }
        }
      })
      return
    case 'session/new': {
      const id = randomUUID()
      const session = newSession(id, [], request.params.cwd)
      session.append = appendFrom(request.params)
      session.servers = serversFrom(request.params?.mcpServers)
      sessions.set(id, session)
      emit({
        jsonrpc: '2.0',
        id: request.id,
        result: { sessionId: id, ...realSessionNew }
      })
      return
    }
    case 'session/resume':
    case 'session/load': {
      const session = sessionNamed(request.params.sessionId)
      session.cwd = request.params.cwd ?? session.cwd
      session.append = appendFrom(request.params)
      session.servers = serversFrom(request.params?.mcpServers)
      emit({ jsonrpc: '2.0', id: request.id, result: {} })
      return
    }
    case 'session/fork': {
      const source = sessionNamed(request.params.sessionId)
      const id = randomUUID()
      const session = newSession(id, source.words, source.cwd)
      saveWords(session)
      session.append = appendFrom(request.params)
      session.servers = serversFrom(request.params?.mcpServers)
      sessions.set(id, session)
      emit({ jsonrpc: '2.0', id: request.id, result: { sessionId: id } })
      return
    }
    case 'session/set_model':
    case 'session/set_mode': {
      // STAND_IN_REFUSE_MODE=plan refuses a set_mode to that mode; STAND_IN_DELAY_MS delays the answer.
      const refused =
        request.method === 'session/set_mode' &&
        request.params?.modeId === process.env.STAND_IN_REFUSE_MODE
      const answer = refused
        ? {
            jsonrpc: '2.0',
            id: request.id,
            error: {
              code: -32602,
              message: `${request.method} refused by the stand-in.`
            }
          }
        : { jsonrpc: '2.0', id: request.id, result: {} }
      const delay = Number(process.env.STAND_IN_DELAY_MS || 0)
      if (delay > 0) setTimeout(() => emit(answer), delay)
      else emit(answer)
      return
    }
    case 'session/prompt': {
      const session = sessionNamed(request.params.sessionId)
      // A message sent while a turn runs answers the held turns of this session.
      if (session.open.size > 0) {
        for (const [id, prompt] of held) {
          if (prompt.session === session) {
            held.delete(id)
            finish(session, prompt.id, `held: ${prompt.text}`, 'end_turn')
          }
        }
      }
      runTurn(session, request).catch(error => {
        finish(
          session,
          request.id,
          `stand-in error: ${String(error?.message ?? error)}`,
          'end_turn'
        )
      })
      return
    }
    default:
      emit({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: `Method not found: ${request.method}` }
      })
  }
})
