// Bundled into Hyper, then written beside the installed SDK before launch.
export const workerScript = String.raw`import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const state = { disconnected: false, login: null, closing: false }
process.stdin.on('end', () => { state.disconnected = true })
const write = value => {
  if (!state.disconnected) process.stdout.write(JSON.stringify(value) + '\n')
}
const sdkPath = process.argv[2]
if (sdkPath === undefined) throw new Error('SDK path missing')
const sdkVersionArg = process.argv[3]
const loadedSdkVersion = () =>
  typeof sdkVersionArg === 'string' && sdkVersionArg.length > 0
    ? sdkVersionArg
    : undefined
// The import is deliberately indirect: @cursor/sdk is installed by Hyper,
// not resolved from Hyper's package dependencies.
const sdk = await import(pathToFileURL(sdkPath).href)
const string = value => typeof value === 'string' ? value : undefined
const model = value => ({
  id: string(value?.id),
  displayName: string(value?.displayName),
  ...(typeof value?.description === 'string' ? { description: value.description } : {}),
  ...(Array.isArray(value?.parameters) ? { parameters: value.parameters.map(item => ({
    id: string(item?.id),
    values: Array.isArray(item?.values) ? item.values.map(choice => ({
      value: string(choice?.value),
      ...(typeof choice?.displayName === 'string' ? { displayName: choice.displayName } : {})
    })) : [],
    ...(typeof item?.displayName === 'string' ? { displayName: item.displayName } : {})
  })) } : {}),
  ...(Array.isArray(value?.variants) ? { variants: value.variants.map(item => ({
    displayName: string(item?.displayName),
    params: Array.isArray(item?.params) ? item.params.map(param => ({
      id: string(param?.id), value: string(param?.value)
    })) : [],
    ...(typeof item?.isDefault === 'boolean' ? { isDefault: item.isDefault } : {}),
    ...(typeof item?.isMaxMode === 'boolean' ? { isMaxMode: item.isMaxMode } : {})
  })) } : {})
})

// Keep this capture in sync with Hyper's SDK error serializer. This file
// becomes a standalone Node program beside the installed SDK.
function captureErrorFields(error) {
  const text = value => {
    try { return String(value) } catch { return '[unreadable value]' }
  }
  const ancestors = new WeakSet()
  function encode(value) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value !== 'object' || ancestors.has(value)) return text(value)
    ancestors.add(value)
    const read = key => {
      try { return encode(Reflect.get(value, key)) } catch (cause) { return text(cause) }
    }
    try {
      if (Array.isArray(value))
        return Array.from({ length: value.length }, (_, index) => read(String(index)))
      const keys = new Set(Object.keys(value))
      if (value instanceof Error) {
        for (const key of ['name', 'message', 'stack', 'cause'])
          if (key in value) keys.add(key)
      } else if ('toJSON' in value) {
        const toJSON = Reflect.get(value, 'toJSON')
        if (typeof toJSON === 'function') {
          const json = toJSON.call(value)
          if (json !== value) return encode(json)
        }
      }
      return Object.fromEntries([...keys].map(key => [key, read(key)]))
    } catch {
      return text(value)
    } finally {
      ancestors.delete(value)
    }
  }
  return encode(error)
}

const failure = error => {
  const raw = captureErrorFields(error)
  const fields = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    ...fields,
    ...(error instanceof sdk.RateLimitError
      ? { name: 'RateLimitError' }
      : error instanceof sdk.AuthenticationError
        ? { name: 'AuthenticationError' }
        : {}),
    raw
  }
}
const limitsRequests = new Map()

const close = async () => {
  if (state.closing) return
  state.closing = true
  state.login?.abort()
  for (const request of limitsRequests.values()) request.abort()
  const bound = setTimeout(() => process.exit(0), 2000)
  bound.unref()
  await sdk.Agent.disposeLocalStores()
  clearTimeout(bound)
  process.exitCode = 0
}

const readLimits = async signal => {
  const credentials = await new sdk.FileCredentialStore(sdk.getDefaultSdkAuthPath()).load()
  if (credentials === undefined) return { kind: 'signed-out' }

  const post = (path, token, headers = {}) => fetch('https://api2.cursor.sh/' + path, {
    method: 'POST',
    redirect: 'manual',
    signal,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'x-cursor-client-type': 'sdk',
      'x-cursor-client-version': 'sdk-' + loadedSdkVersion(),
      ...headers
    },
    body: '{}'
  })
  const read = async (response, operation) => {
    if (!response.ok) {
      const error = new Error('Cursor ' + operation + ' returned HTTP ' + response.status)
      error.response = {
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers),
        body: await response.text()
      }
      throw error
    }
    const body = await response.text()
    try {
      return JSON.parse(body)
    } catch {
      // A malformed dashboard body still belongs with the other reply.
      return body
    }
  }

  const exchange = await post('auth/exchange_user_api_key', credentials.apiKey)
  if (exchange.status === 401) return { kind: 'signed-out' }
  const result = await read(exchange, 'key exchange')
  if (typeof result?.accessToken !== 'string' || result.accessToken.length === 0)
    throw new Error('Cursor key exchange did not return an access token')

  const dashboard = async method => read(
    await post('aiserver.v1.DashboardService/' + method, result.accessToken, {
      'Connect-Protocol-Version': '1',
      'x-ghost-mode': 'true',
      'x-cursor-app-domain': 'agent'
    }),
    method
  )
  const [me, currentPeriodUsage] = await Promise.all([
    dashboard('GetMe'),
    dashboard('GetCurrentPeriodUsage')
  ])
  return { kind: 'read', me, currentPeriodUsage }
}

const dispatch = async request => {
  const { id, op } = request
  try {
    switch (op) {
      case 'status': {
        const result = await sdk.Cursor.auth.status()
        if (result?.status !== 'logged-in' && result?.status !== 'logged-out')
          throw new Error('Invalid account status')
        const sdkVersion = loadedSdkVersion()
        write({ id, value: {
          status: result.status,
          ...(sdkVersion === undefined ? {} : { sdkVersion }),
          ...(typeof result.email === 'string' ? { email: result.email } : {})
        } })
        return
      }
      case 'limits': {
        const controller = new AbortController()
        limitsRequests.set(id, controller)
        try {
          write({ id, value: await readLimits(controller.signal) })
        } finally {
          limitsRequests.delete(id)
        }
        return
      }
      case 'cancel-limits':
        limitsRequests.get(id)?.abort()
        return
      case 'models': {
        const listed = await sdk.Cursor.models.list()
        if (!Array.isArray(listed)) throw new Error('Invalid model list')
        const sdkVersion = loadedSdkVersion()
        write({ id, value: {
          models: listed.map(model),
          ...(sdkVersion === undefined ? {} : { sdkVersion })
        } })
        return
      }
      case 'login': {
        const apiKeyName = string(request['clientName'])
        if (apiKeyName === undefined || apiKeyName.length === 0)
          throw new Error('Client name missing')
        state.login?.abort()
        const controller = new AbortController()
        state.login = controller
        try {
          // Never read or serialize the returned key.
          await sdk.Cursor.auth.login({
            openBrowser: false,
            signal: controller.signal,
            apiKeyName,
            onLoginUrl: url => {
              if (state.login === controller && !controller.signal.aborted && typeof url === 'string')
                write({ id, event: 'login-url', url })
            }
          })
        } catch (error) {
          if (!controller.signal.aborted) throw error
          return
        } finally {
          if (state.login === controller) state.login = null
        }
        if (!controller.signal.aborted) write({ id, value: 'signed-in' })
        return
      }
      case 'delete-scratch': {
        const scratchId = string(request.scratchId)
        const cwd = string(request.cwd)
        if (!scratchId || scratchId.startsWith('bc-') || !cwd)
          throw new Error('Cursor scratch deletion requires a local agent and workspace.')
        if (typeof sdk.Agent.delete !== 'function') {
          write({ id, value: 'skipped' })
          return
        }
        await sdk.Agent.delete(scratchId, { cwd })
        write({ id, value: 'deleted' })
        return
      }
      case 'cancel-login':
        state.login?.abort()
        write({ id, value: true })
        return
      case 'close': {
        await close()
        write({ id, value: true })
        return
      }
      default:
        throw new Error('Unknown operation')
    }
  } catch (error) {
    write({ id, error: failure(error) })
  }
}

const parseLine = line => {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = parseLine(line)
  if (request !== undefined) void dispatch(request)
}
await close()
process.exit(0)
`
