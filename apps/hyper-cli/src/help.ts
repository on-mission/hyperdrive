import { providerHelp } from './providers.js'
import {
  defaultUsageWindow,
  defaultUsageWindowPhrase,
  windows
} from './usage-window.js'

const sinceChoices = Object.keys(windows).join('|')

const providers = (): readonly string[] => ['', ...providerHelp(), '']

/**
 * Each command's usage lines, the one copy. The command table carries
 * them; the root help and the command's own help both print them.
 */
export const usage = {
  serve: [
    '  hyper serve [--data <dir>] [--keeper <path>]',
    '              [--executable <id>=<path>] [--home <id>=<dir>]'
  ],
  start: [
    '  hyper start <provider> --folder <dir> [--model <id>]',
    '                    [--set <option>=<choice>]',
    '                    [--append-system-prompt <file>]',
    '                    [--mcp <name>=<json>]',
    '                    [--data <dir>] [--detach] [--json] "<message>"'
  ],
  send: [
    '  hyper send <session> "<message>" [--now] [--attach] [--data <dir>]',
    '                                   [--json]'
  ],
  stop: ['  hyper stop <session> [--data <dir>] [--json]'],
  approve: [
    '  hyper approve <session> <approval> <choice> [--data <dir>] [--json]'
  ],
  attach: [
    '  hyper attach <session> [--after <eventId>] [--raw] [--json]',
    '                         [--data <dir>]'
  ],
  history: ['  hyper history <session> [--data <dir>] [--json]'],
  sessions: ['  hyper sessions [--data <dir>] [--json]'],
  usage: [
    `  hyper usage [--since ${sinceChoices}] [--history] [--data <dir>] [--json]`
  ],
  status: [
    '  hyper status [--provider <id>] [--executable <path>]',
    '               [--home <dir>] [--data <dir>] [--json]'
  ],
  setup: ['  hyper setup [provider] [--data <dir>] [--json]'],
  install: ['  hyper install <provider> [--data <dir>] [--yes]'],
  login: [
    '  hyper login <provider> [--home <dir>] [--executable <path>]',
    '                         [--data <dir>] [--lane <id>] [--no-browser]'
  ],
  models: [
    '  hyper models <provider> [--all] [--refresh]',
    '                          [--executable <path>] [--home <dir>]',
    '                          [--data <dir>] [--json]'
  ]
} as const satisfies Record<string, readonly string[]>

/** The root help, its usage block built from every command's usage. */
export const rootHelp = (usages: readonly (readonly string[])[]): string =>
  [
    'Usage:',
    ...usages.flat(),
    '  hyper --help',
    '',
    'serve runs a session manager with every built-in provider.',
    'start, send, stop, approve, attach, history, sessions, and usage',
    'use that manager.',
    'status, setup, install, login, and models talk to a provider',
    'in this process and do not need serve.',
    ...providers(),
    'Exit codes:',
    '  0  success',
    '  1  the command failed',
    '  2  the arguments are not valid',
    ''
  ].join('\n')

export const serveHelp = [
  'Usage:',
  ...usage.serve,
  '',
  'Run a session manager in the foreground until SIGINT or SIGTERM.',
  'Every built-in provider is registered. Shutting down stops',
  'what each provider started.',
  '',
  '  --data <dir>              data folder',
  '  --keeper <path>           Keeper executable; default: the one in',
  '                            @on-mission/hyperdrive-keeper-<platform>-<arch>',
  '  --executable <id>=<path>  executable for one provider, repeatable',
  '  --home <id>=<dir>         home folder for one provider, repeatable',
  '  --verbose                 print a stack trace after a failure',
  '  -h, --help                show this help',
  ...providers(),
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const sessionsHelp = [
  'Usage:',
  ...usage.sessions,
  '',
  'List sessions from the running session manager.',
  '',
  '  --data <dir>  data folder',
  '  --json        print the list as JSON',
  '  --verbose     print a stack trace after a failure',
  '  -h, --help    show this help',
  '',
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const usageHelp = [
  'Usage:',
  ...usage.usage,
  '',
  'Sum token and cost metadata from the served session manager.',
  `The default window is ${defaultUsageWindowPhrase}. ` +
    'Estimated cost is an API list price,',
  'not a subscription bill. Vendor history files are read only with --history.',
  '',
  `  --since ${sinceChoices}  window ending now; default ${defaultUsageWindow}`,
  '  --history           read usage saved by the harnesses',
  '                      history files: all your usage, and the part Hyper ran',
  '  --data <dir>        data folder',
  '  --json              print the summary as JSON',
  '  --verbose           print a stack trace after a failure',
  '  -h, --help          show this help',
  '',
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const statusHelp = [
  'Usage:',
  ...usage.status,
  '',
  'Show whether a provider is installed, signed in, and ready.',
  'Omit --provider to show every provider.',
  'Runs in this process and does not need hyper serve.',
  '',
  '  --provider <id>      provider to check',
  '  --executable <path>  executable for the selected provider',
  '  --home <dir>         home folder for the selected provider',
  '  --data <dir>         data folder',
  '  --json               print the status as JSON',
  '  --verbose            print a stack trace after a failure',
  '  -h, --help           show this help',
  ...providers(),
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const setupHelp = [
  'Usage:',
  ...usage.setup,
  '',
  'Show how a provider is installed and how a user signs in.',
  'Omit the provider to show every provider.',
  'The command is what hyper install would run on this system, such',
  'as only the Agent SDK when Claude Code is already there. Checking',
  "the offer may read Claude Code's version. Nothing is installed.",
  'Runs in this process and does not need hyper serve.',
  '',
  '  --data <dir>  data folder',
  '  --json        print the setup data as JSON',
  '  --verbose   print a stack trace after a failure',
  '  -h, --help  show this help',
  ...providers(),
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const installHelp = [
  'Usage:',
  ...usage.install,
  '',
  'Install a provider with the command for this system: the vendor',
  "command, or only the provider's SDK when the CLI is already there.",
  'The command and the changes are shown first. Without --yes,',
  'Hyper asks before installing. Checking the offer may read Claude',
  "Code's version. After consent, Hyper checks whether the install is needed.",
  'The vendor script runs as you, and it is fetched when it runs.',
  'Runs in this process and does not need hyper serve.',
  '',
  '  --data <dir>  data folder',
  '  --yes       run without asking',
  '  --verbose   print a stack trace after a failure',
  '  -h, --help  show this help',
  ...providers(),
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const loginHelp = [
  'Usage:',
  ...usage.login,
  '',
  'Sign in with a provider in this process. This does not need',
  'hyper serve. The home folder must be under ~/.tails-proof/homes/,',
  'except for a provider that takes no home (Antigravity): omit --home.',
  'If the vendor asks for a code after the link, type it and press Enter.',
  "Omit --lane to use the provider's default lane.",
  '',
  '  --home <dir>         provider home folder',
  '  --executable <path>  provider executable',
  '  --data <dir>         data folder',
  '  --lane <id>          sign-in lane',
  '  --no-browser         print the link without opening it',
  '  --verbose            print a stack trace after a failure',
  '  -h, --help           show this help',
  ...providers(),
  'Exit codes:',
  '  0  signed in, or the sign-in was cancelled',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const modelsHelp = [
  'Usage:',
  ...usage.models,
  '',
  'List the models in a signed-in provider catalogue.',
  'Runs in this process and does not need hyper serve.',
  '',
  '  --all                include hidden models',
  '  --refresh            read the catalogue again',
  '  --executable <path>  provider executable',
  '  --home <dir>         provider home folder',
  '  --data <dir>         data folder',
  '  --json               print JSON',
  '  --verbose            print a stack trace after a failure',
  '  -h, --help           show this help',
  ...providers(),
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const startHelp = [
  'Usage:',
  ...usage.start,
  '',
  'Start a session and stream until the turn ends.',
  '--model defaults to the catalogue default model.',
  'A setting boolean is true or false.',
  'Ctrl-C detaches and leaves the session running.',
  '',
  '  --folder <dir>                 folder the provider works in',
  '  --model <id>                   model id',
  '  --set <option>=<choice>        setting, repeatable',
  '  --append-system-prompt <file>  text added to the prompt',
  '  --mcp <name>=<json>            MCP server to add, repeatable',
  '  --data <dir>                   data folder',
  '  --detach                       print the session id and return',
  '  --json                         print JSON objects, one per line',
  '  --verbose                      print a stack trace after a failure',
  '  -h, --help                     show this help',
  ...providers(),
  'Exit codes:',
  '  0  the turn completed, stopped, or was interrupted; or you detached',
  '  1  the turn failed or the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const sendHelp = [
  'Usage:',
  ...usage.send,
  '',
  'Send a message. It is queued: it starts a turn at once when none is',
  'running, and otherwise waits for the running turn to end. With --now it',
  'acts at once instead: it answers a question, steers the running turn,',
  'or starts a new turn. A send also releases a Stop hold.',
  '--attach streams until the first turn ends.',
  'Ctrl-C while attached detaches and leaves the session running.',
  '',
  '  --now        answer, steer or start now, without queueing',
  '  --attach     stream until the first turn ends after sending',
  '  --data <dir> data folder',
  '  --json       print JSON objects, one per line',
  '  --verbose    print a stack trace after a failure',
  '  -h, --help   show this help',
  '',
  'Exit codes:',
  '  0  the message was sent; the first turn ending after an attached send completed, stopped, or was interrupted',
  '  1  the first turn ending after an attached send failed, or the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const stopHelp = [
  'Usage:',
  ...usage.stop,
  '',
  'Stop the running turn, including one waiting on a question.',
  'The session stays open. An idle session is left as it is.',
  '',
  '  --data <dir> data folder',
  '  --json       print the result as JSON',
  '  --verbose    print a stack trace after a failure',
  '  -h, --help   show this help',
  '',
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const approveHelp = [
  'Usage:',
  ...usage.approve,
  '',
  'Answer one open approval request.',
  '',
  '  --data <dir> data folder',
  '  --json       print the result as JSON',
  '  --verbose    print a stack trace after a failure',
  '  -h, --help   show this help',
  '',
  'Exit codes:',
  '  0  the approval was answered',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const attachHelp = [
  'Usage:',
  ...usage.attach,
  '',
  'Replay the session, then stream live until Ctrl-C.',
  'Ctrl-C detaches and leaves the session running.',
  '',
  '  --after <eventId>  start after this event',
  '  --raw              include vendor frames',
  '  --json             print JSON objects, one per line',
  '  --data <dir>       data folder',
  '  --verbose          print a stack trace after a failure',
  '  -h, --help         show this help',
  '',
  'Exit codes:',
  '  0  you detached',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')

export const historyHelp = [
  'Usage:',
  ...usage.history,
  '',
  'Print the stored conversation.',
  '',
  '  --data <dir> data folder',
  '  --json       print JSON objects, one per line',
  '  --verbose    print a stack trace after a failure',
  '  -h, --help   show this help',
  '',
  'Exit codes:',
  '  0  success',
  '  1  the command failed',
  '  2  the arguments are not valid',
  ''
].join('\n')
