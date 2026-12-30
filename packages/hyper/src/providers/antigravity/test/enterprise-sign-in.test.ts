import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { resolveSignInLane } from '../../setup.js'
import { writeEnterpriseSettings } from '../enterprise-sign-in.js'
import { createAntigravityServices } from '../services.js'
import { antigravitySetup } from '../setup.js'

vi.mock('../history.js', () => ({
  readAntigravityHistory: async () => ({
    records: [],
    sources: [
      {
        provider: 'antigravity',
        folders: ['Antigravity local history'],
        found: true,
        unlistedFolders: 0,
        files: 1,
        filesSkipped: 0,
        filesFromCache: 0,
        unreadableFiles: 0,
        failedFiles: 0,
        records: 0,
        duplicates: 0,
        malformed: 0,
        pending: 0,
        earliestAt: null,
        durationMs: 0
      }
    ]
  })
}))

const temporary = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hyper-agy-enterprise-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const cliFolder = (home: string) => join(home, '.gemini', 'antigravity-cli')
const readJsonFile = async (file: string) =>
  JSON.parse(await readFile(file, 'utf8')) as unknown

test('the enterprise lane takes a region only from its choices', () => {
  const start = (region: string) =>
    resolveSignInLane(antigravitySetup, {
      lane: 'enterprise',
      inputs: { projectId: 'my-project', region }
    })
  for (const region of ['us', 'global', 'eu'])
    expect(start(region).id).toBe('enterprise')
  expect(() => start('us-central1')).toThrow(
    expect.objectContaining({ kind: 'invalid-request' })
  )
  expect(() =>
    resolveSignInLane(antigravitySetup, {
      lane: 'enterprise',
      inputs: { region: 'us' }
    })
  ).toThrow(expect.objectContaining({ kind: 'invalid-request' }))
})

test('enterprise settings are written into a profile that has none', async () => {
  const home = await temporary()
  await writeEnterpriseSettings({ home, project: 'my-project', location: 'eu' })
  expect(await readJsonFile(join(cliFolder(home), 'settings.json'))).toEqual({
    gcp: { project: 'my-project', location: 'eu' }
  })
  expect(
    await readJsonFile(join(cliFolder(home), 'cache', 'onboarding.json'))
  ).toEqual({ previousAuthMethod: 'gcp' })
})

test('enterprise settings keep every other key', async () => {
  const home = await temporary()
  await mkdir(join(cliFolder(home), 'cache'), { recursive: true })
  await writeFile(
    join(cliFolder(home), 'settings.json'),
    JSON.stringify({ theme: 'dark', gcp: { project: 'old', location: 'us' } })
  )
  await writeFile(
    join(cliFolder(home), 'cache', 'onboarding.json'),
    JSON.stringify({ onboardingComplete: false, previousAuthMethod: 'oauth' })
  )
  await writeEnterpriseSettings({ home, project: 'new', location: 'global' })
  expect(await readJsonFile(join(cliFolder(home), 'settings.json'))).toEqual({
    theme: 'dark',
    gcp: { project: 'new', location: 'global' }
  })
  expect(
    await readJsonFile(join(cliFolder(home), 'cache', 'onboarding.json'))
  ).toEqual({ onboardingComplete: false, previousAuthMethod: 'gcp' })
})

test('a settings file that is not a JSON object is refused and left as it is', async () => {
  for (const content of ['{ not json', '["a list"]']) {
    const home = await temporary()
    await mkdir(cliFolder(home), { recursive: true })
    const file = join(cliFolder(home), 'settings.json')
    await writeFile(file, content)
    await expect(
      writeEnterpriseSettings({ home, project: 'p', location: 'us' })
    ).rejects.toThrow('is not a JSON object, so Hyper did not change it')
    expect(await readFile(file, 'utf8')).toBe(content)
  }
})

// A stand-in agy: `login --no-browser` prints the link and reads the code
// from its stdin; `acp` answers the signed-in check.
const standIn = async () => {
  const home = await temporary()
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const executable = join(home, 'agy')
  const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.6.2'); process.exit(0); }
if (args[0] === 'conversations' && args[1] === 'clean') {
  const id = args.at(-1);
  if (args.includes('--help')) { console.log('Usage: conversations clean [id...]'); process.exit(0); }
  if (args.includes('--dry-run')) { console.log(['Matched 1 conversation(s) to delete (416.0 KB on disk):','  ID                                    SIZE      MODIFIED    ROLE  TITLE','  ' + id + '  416.0 KB  2026-12-29  main  (untitled)','','Dry run only; no changes made.'].join('\\n')); process.exit(0); }
  if (args.includes('--yes')) process.exit(0);
  process.exit(1);
}
if (args[0] === 'login' && args[1] === '--no-browser') {
  const settings = fs.readFileSync(path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8');
  const { project, location } = JSON.parse(settings).gcp;
  console.log('Open this URL in a browser to sign in with Google:\\n\\n  https://accounts.google.test/o/oauth2/auth?client=enterprise\\n');
  process.stdout.write('Paste the authorization code (or full callback URL) and press Enter: ');
  readline.createInterface({ input: process.stdin }).once('line', code => {
    if (code === 'good-code') {
      console.log('Signed in as person@example.test (Gemini Enterprise Plus (Project: ' + project + ', Location: ' + location + ')).');
      process.exit(0);
    }
    console.error('Error: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."');
    process.exit(1);
  });
} else {
  const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') send(id, { authMethods: [{ id: 'oauth-personal' }] });
    if (method === 'session/new') send(id, { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  });
}
`
  await writeFile(executable, script)
  await chmod(executable, 0o755)
  const service = createAntigravityServices({ clientName: 'test', executable })
  onTestFinished(() => service.close())
  return { service, home }
}

const submit = (
  service: Awaited<ReturnType<typeof standIn>>['service'],
  inputs: Record<string, string>
) => {
  const { submit } = service.account.signIn
  if (submit === undefined) throw new Error('Antigravity takes no input.')
  return submit(inputs)
}

const startEnterprise = (
  service: Awaited<ReturnType<typeof standIn>>['service']
) =>
  service.account.signIn.start({
    signal: new AbortController().signal,
    lane: 'enterprise',
    inputs: { projectId: 'my-project', region: 'us' }
  })

test.skipIf(process.platform === 'win32')(
  'enterprise sign-in saves the project, relays the link and hands agy the code',
  async () => {
    const { service, home } = await standIn()
    const started = await startEnterprise(service)
    expect(started).toMatchObject({
      next: 'open-link',
      url: 'https://accounts.google.test/o/oauth2/auth?client=enterprise'
    })
    expect(await readJsonFile(join(cliFolder(home), 'settings.json'))).toEqual({
      gcp: { project: 'my-project', location: 'us' }
    })
    await submit(service, { code: 'good-code' })
    expect(await started.finished).toBe('signed-in')
    if (!('output' in started)) throw new Error('no output')
    expect(await started.output).toContain(
      'Signed in as person@example.test (Gemini Enterprise Plus (Project: my-project, Location: us)).'
    )
  }
)

test.skipIf(process.platform === 'win32')(
  "a code agy rejects fails with agy's own words",
  async () => {
    const { service } = await standIn()
    const started = await startEnterprise(service)
    await submit(service, { code: 'wrong-code' })
    await expect(started.finished).rejects.toThrow(
      /exit 1[\s\S]*"invalid_grant" "Malformed auth code\."/
    )
  }
)
