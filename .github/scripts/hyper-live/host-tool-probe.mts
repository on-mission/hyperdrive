// .github/scripts/hyper-live/host-tool-probe.mts
//
// TEST-ONLY. Never ships, and no package imports it. It is a consumer host
// tool round trip through Hyper's Node relay, a check that used to be run
// by hand (manual checklist items §2.6, §5.4). It lives outside every package on
// purpose: packages/hyper compiles src/** into dist, and this must not end
// up there.
//
// hyper-live.yml copies it into a scratch folder whose node_modules links to
// the tree under test (@on-mission/hyperdrive, its zod, the root @types/node), type-
// checks it there with that tree's own tsc and tsconfig.base.json, and runs
// it with Node's type stripping. The type-check and the run resolve the same
// imports the same way, so what is checked is what runs.
//
// Usage: node host-tool-probe.mts <provider> <data folder> <work folder>
//
// With no arguments it prints the usage and exits 2, after its imports have
// loaded. The unsigned lane uses that to prove the imports resolve at run
// time, with no sign-in. The round trip itself needs a signed-in provider.
//
// Exit 0 when every pass criterion holds, 1 when one does not, 2 on usage.
// Pass criteria (item §2.6): the turn completes; a host tool.started event
// and a call reach the handler; the reply carries the token; a relay process
// runs as `<node> … host-tool relay`; its socket folder /tmp/hm-<pid>-… exists;
// a Pss line is read for every relay (§5.4, a measurement with no limit).

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createSessionManager, type SharedEntry } from '@on-mission/hyperdrive'
import { builtInProviders } from '@on-mission/hyperdrive/providers'
import { z } from 'zod'

const usage =
  'Usage: node host-tool-probe.mts <provider> <data folder> <work folder>'

const [providerId, dataDirectory, folder] = process.argv.slice(2)
if (
  providerId === undefined ||
  dataDirectory === undefined ||
  folder === undefined
) {
  console.error(usage)
  process.exit(2)
}
const entry = builtInProviders.find(item => item.id === providerId)
if (entry === undefined) {
  console.error(`No built-in provider is named ${providerId}.`)
  process.exit(2)
}

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms)
  })

/** `pgrep -af` lines, or none. pgrep exits 1 when nothing matches. */
const pgrep = (pattern: string): string[] => {
  try {
    return execFileSync('pgrep', ['-af', pattern], { encoding: 'utf8' })
      .split('\n')
      .filter(line => line.length > 0)
  } catch {
    return []
  }
}

/** The Rss and Pss lines of a process's smaps_rollup, or why not. */
const pssLines = (pid: string): string[] => {
  try {
    return readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8')
      .split('\n')
      .filter(line => /^(Rss|Pss|Pss_Anon|Pss_File|Pss_Shmem):/.test(line))
  } catch (error) {
    return [`unreadable: ${String(error)}`]
  }
}

const token = `hyper-live-${Date.now()}`
const calls: string[] = []
const tools = [
  {
    name: 'h3_echo',
    description: 'Returns a token. Pass any word.',
    input: z.object({ word: z.string() })
  }
] as const

// The Keeper: HYPER_KEEPER_BINARY, else the cargo build in the checkout under
// test (the folder holding the linked @on-mission/hyperdrive). Hyper has no other
// fallback, and throws when neither is given.
const checkout = join(
  dirname(createRequire(import.meta.url).resolve('@on-mission/hyperdrive')),
  '../../..'
)
const keeperBinary =
  process.env['HYPER_KEEPER_BINARY'] ??
  ['release', 'debug']
    .map(profile => join(checkout, 'keeper/target', profile, 'hyper-keeper'))
    .find(path => existsSync(path))

const manager = await createSessionManager({
  dataDirectory,
  ...(keeperBinary === undefined ? {} : { keeperBinary }),
  providers: [entry.create({ clientName: 'hyper-live-probe', dataDirectory })],
  hostTools: {
    name: 'h3probe',
    helpers: 'allow',
    tools,
    call: async call => {
      calls.push(call.tool)
      console.error(
        `HOST_TOOL_CALLED tool=${call.tool} caller=${call.caller.kind} input=${JSON.stringify(call.input)}`
      )
      return { text: `token ${token}` }
    }
  }
})

const failures: string[] = []
try {
  const catalogue = await manager.listCatalogue({ providerId })
  // startSession requires a model; the CLI picks it the same way
  // (apps/hyper-cli session-commands: the catalogue default).
  const model =
    catalogue.defaultModelId ??
    catalogue.models.find(item => item.hidden !== true)?.id
  if (model === undefined) {
    throw new Error(`The ${providerId} catalogue has no visible model.`)
  }
  const { sessionId } = await manager.startSession({
    provider: providerId,
    folder,
    model,
    hostTools: ['h3_echo'],
    text: 'Call the h3_echo tool (MCP server h3probe) with the word hello, then reply with exactly the token it returned.'
  })

  // Up to 180 s for the turn to end; the log is re-read whole each time.
  let log: SharedEntry[] = []
  for (
    let attempt = 0;
    attempt < 180 && !log.some(item => item.type === 'turn.completed');
    attempt++
  ) {
    const next: SharedEntry[] = []
    await manager.read({ sessionId }, item => {
      next.push(item)
    })
    log = next
    await sleep(1000)
  }
  for (const item of log) console.log(JSON.stringify(item))

  const completed = log.find(item => item.type === 'turn.completed')
  const outcome =
    completed?.type === 'turn.completed' ? completed.outcome : 'none'
  const hostStarted = log.filter(
    item => item.type === 'tool.started' && item.kind === 'host'
  ).length
  const reply = log
    .flatMap(item => (item.type === 'text.completed' ? [item.text] : []))
    .join(' ')

  // Measured while the manager, and so the relay, is still open.
  const relays = pgrep('host-tool relay')
  const socketFolders = readdirSync('/tmp').filter(name =>
    name.startsWith(`hm-${process.pid}-`)
  )
  for (const line of relays) {
    const [pid] = line.split(' ')
    if (pid === undefined) continue
    const pss = pssLines(pid)
    console.error(`RELAY pid=${pid} ${pss.join(' ')}`)
    if (!pss.some(item => item.startsWith('Pss:'))) {
      failures.push(`no Pss line for relay ${pid}`)
    }
  }

  console.error(
    `RESULT session=${sessionId} outcome=${outcome} hostToolStarted=${hostStarted} calls=${calls.length} tokenInReply=${reply.includes(token)} relays=${relays.length} socketFolders=${socketFolders.join(',') || 'none'}`
  )
  if (outcome !== 'completed') failures.push(`outcome is ${outcome}`)
  if (hostStarted < 1) failures.push('no host tool.started event')
  if (calls.length < 1) failures.push('the host tool handler was not called')
  if (!reply.includes(token)) failures.push('the reply lacks the token')
  if (!relays.some(line => line.includes(` ${process.execPath} `))) {
    failures.push(`no relay runs as ${process.execPath}`)
  }
  if (socketFolders.length === 0) {
    failures.push(`no /tmp/hm-${process.pid}-… socket folder`)
  }
} finally {
  await manager.close()
}

for (const failure of failures) console.error(`FAIL ${failure}`)
process.exit(failures.length === 0 ? 0 : 1)
