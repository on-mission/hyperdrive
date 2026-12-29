import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { omit } from 'radash'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi
} from 'vitest'
import { dropDeadSessionEnvironment, processEnvironment } from '../index.js'
import { loginShellEnvironment } from '../login-shell-environment.js'

const bus = 'DBUS_SESSION_BUS_ADDRESS'
const runtime = 'XDG_RUNTIME_DIR'

// Real paths: a live Unix socket, a plain file, a folder, and paths under a
// folder that was never created.
type Paths = {
  liveSocket: string
  liveFile: string
  liveFolder: string
  deadSocket: string
  otherDeadSocket: string
  deadFolder: string
}

const state: { root: string; server: Server | null; paths: Paths | null } = {
  root: '',
  server: null,
  paths: null
}

const paths = (): Paths => {
  if (state.paths === null) throw new Error('The fixture paths are not ready.')
  return state.paths
}

const windows = process.platform === 'win32'

beforeAll(async () => {
  if (windows) return
  // Short: a Unix socket path has a length limit (104 bytes on macOS).
  const root = await mkdtemp(join(tmpdir(), 'hyper-se-'))
  state.root = root
  const liveFolder = join(root, 'run')
  await mkdir(liveFolder)
  const liveFile = join(root, 'file')
  await writeFile(liveFile, '')
  const liveSocket = join(root, 'bus')
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(liveSocket, () => resolve())
  })
  state.server = server
  state.paths = {
    liveSocket,
    liveFile,
    liveFolder,
    deadSocket: join(root, 'gone', 'bus'),
    otherDeadSocket: join(root, 'gone', 'other-bus'),
    deadFolder: join(root, 'gone', 'run')
  }
})

afterAll(async () => {
  const server = state.server
  if (server !== null) {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  if (state.root !== '') await rm(state.root, { recursive: true, force: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

// D-Bus escapes a byte in a value as %XX; `/` is %2f.
const escaped = (path: string): string => path.replaceAll('/', '%2f')

const ordinary = { PATH: '/usr/bin:/bin', HOME: '/home/person', LANG: 'C' }

describe.skipIf(windows)(
  'dropDeadSessionEnvironment: the desktop bus address',
  () => {
    test.each<{ name: string; address: (p: Paths) => string; kept: boolean }>([
      {
        name: 'a unix path that does not exist',
        address: p => `unix:path=${p.deadSocket}`,
        kept: false
      },
      {
        name: 'a dead unix path with a guid',
        address: p =>
          `unix:path=${p.deadSocket},guid=0123456789abcdef0123456789abcdef`,
        kept: false
      },
      {
        name: 'every unix path dead',
        address: p =>
          `unix:path=${p.deadSocket};unix:path=${p.otherDeadSocket}`,
        kept: false
      },
      {
        name: 'a dead unix path written with %2f escapes',
        address: p => `unix:path=${escaped(p.deadSocket)}`,
        kept: false
      },
      {
        name: 'a live unix socket',
        address: p => `unix:path=${p.liveSocket}`,
        kept: true
      },
      {
        name: 'a unix path to a file that exists',
        address: p => `unix:path=${p.liveFile}`,
        kept: true
      },
      {
        // Read undecoded, this path does not exist; it must not be dropped.
        name: 'a live unix socket written with %2f escapes',
        address: p => `unix:path=${escaped(p.liveSocket)}`,
        kept: true
      },
      {
        name: 'a dead path beside a live one',
        address: p => `unix:path=${p.deadSocket};unix:path=${p.liveSocket}`,
        kept: true
      },
      {
        name: 'an abstract unix socket',
        address: () => 'unix:abstract=/tmp/dbus-AbCdEf,guid=0123',
        kept: true
      },
      {
        name: 'a dead path beside an abstract socket',
        address: p =>
          `unix:path=${p.deadSocket};unix:abstract=/tmp/dbus-AbCdEf`,
        kept: true
      },
      {
        name: 'a tcp address',
        address: () => 'tcp:host=localhost,port=1',
        kept: true
      },
      {
        name: 'a unix dir address',
        address: p => `unix:dir=${p.deadFolder}`,
        kept: true
      },
      {
        name: 'a unix tmpdir address',
        address: p => `unix:tmpdir=${p.deadFolder}`,
        kept: true
      },
      {
        name: 'another transport',
        address: () => 'launchd:env=DBUS_LAUNCHD_SESSION_BUS_SOCKET',
        kept: true
      },
      { name: 'an empty value', address: () => '', kept: true },
      {
        name: 'a value with no transport',
        address: () => 'garbage',
        kept: true
      },
      {
        name: 'a unix key with no =',
        address: p => `unix:path${p.deadSocket}`,
        kept: true
      }
    ])('$name: kept=$kept', ({ address, kept }) => {
      const value = address(paths())
      const input = { ...ordinary, [bus]: value }
      expect(dropDeadSessionEnvironment(input)).toEqual(
        kept ? input : omit(input, [bus])
      )
    })
  }
)

// No permission to look is not evidence the path is gone: such a value may
// still be how the vendor reaches the keyring, so it is kept.
describe.skipIf(windows || process.getuid?.() === 0)(
  'dropDeadSessionEnvironment: a path that cannot be checked',
  () => {
    const closed = (): string => join(state.root, 'closed')

    beforeEach(async () => {
      await mkdir(closed(), { recursive: true })
      await chmod(closed(), 0o000)
    })

    afterEach(async () => {
      await chmod(closed(), 0o700)
    })

    test.each<{ name: string; key: string; value: (folder: string) => string }>(
      [
        {
          name: 'a bus socket under a folder with no permissions',
          key: bus,
          value: folder => `unix:path=${join(folder, 'bus')}`
        },
        {
          name: 'a runtime folder under a folder with no permissions',
          key: runtime,
          value: folder => join(folder, 'run')
        }
      ]
    )('$name is kept', ({ key, value }) => {
      const input = { ...ordinary, [key]: value(closed()) }
      expect(dropDeadSessionEnvironment(input)).toEqual(input)
    })
  }
)

describe.skipIf(windows)('processEnvironment', () => {
  const shellOff = (): void => {
    vi.spyOn(loginShellEnvironment, 'isOn').mockReturnValue(false)
  }
  const shellAnswers = (answer: Record<string, string>): void => {
    vi.spyOn(loginShellEnvironment, 'isOn').mockReturnValue(true)
    vi.spyOn(loginShellEnvironment, 'environment').mockReturnValue(answer)
  }

  // Dropped before the merge, the shell's copy would put them back.
  test('drops dead values that arrive from the login shell', () => {
    vi.stubEnv(bus, undefined)
    vi.stubEnv(runtime, undefined)
    shellAnswers({
      PATH: '/usr/bin',
      [bus]: `unix:path=${paths().deadSocket}`,
      [runtime]: paths().deadFolder
    })
    const env = processEnvironment()
    expect(Object.hasOwn(env, bus)).toBe(false)
    expect(Object.hasOwn(env, runtime)).toBe(false)
  })

  test('keeps a live bus address and runtime folder', () => {
    shellOff()
    vi.stubEnv(bus, `unix:path=${paths().liveSocket}`)
    vi.stubEnv(runtime, paths().liveFolder)
    const env = processEnvironment()
    expect(env[bus]).toBe(`unix:path=${paths().liveSocket}`)
    expect(env[runtime]).toBe(paths().liveFolder)
  })
})
