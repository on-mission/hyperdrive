import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { sdkVersion } from '../sdk-install.js'
import dashboard from './dashboard-usage-ultra.json' with { type: 'json' }

const standInTree = (
  directory: string
): { entry: string; complete: string } => {
  const root = join(directory, 'sdk', sdkVersion)
  return {
    entry: join(
      root,
      'node_modules',
      '@cursor',
      'sdk',
      'dist',
      'esm',
      'index.js'
    ),
    complete: join(root, 'complete')
  }
}

export const writeSdkStandIn = async (
  directory: string,
  mode:
    | 'normal'
    | 'cancel'
    | 'rate-grok'
    | 'rate-other'
    | 'status-secret'
    | 'host'
    | 'helper'
    | 'host-pending'
    | 'result-rate'
    | 'silent'
    | 'long'
    | 'mcp'
    | 'resume'
    | 'usage-fails'
    | 'second-long'
    | 'auth-empty'
    | 'limits-http'
    | 'login-exit'
    | 'login-fails'
    | 'login-stuck-before-link'
    | 'login-stuck-after-link' = 'normal'
): Promise<void> => {
  const { entry, complete } = standInTree(directory)
  await mkdir(dirname(entry), { recursive: true })
  await writeFile(complete, sdkVersion)
  await writeFile(`${dirname(entry)}/package.json`, '{"type":"module"}')
  await writeFile(
    entry,
    `
import { writeFileSync } from 'node:fs';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const directory = ${JSON.stringify(directory)};
export class RateLimitError extends Error { constructor() { super('limit'); this.rateLimit = { reset: 4102444800 }; } }
export class AuthenticationError extends Error {}
export function getDefaultSdkAuthPath() { return 'stand-in-auth.json'; }
let credentialReads = 0;
export class FileCredentialStore {
  async load() {
    if ('${mode}' !== 'limits-http' || credentialReads++ === 0) return undefined;
    return { apiKey: 'fixture-key', backendUrl: 'https://example.invalid' };
  }
}
if ('${mode}' === 'limits-http') {
  const dashboard = ${JSON.stringify(dashboard)};
  let exchanges = 0;
  globalThis.fetch = async (url, options) => {
    const headers = new Headers(options.headers);
    if (options.method !== 'POST' || options.body !== '{}' ||
        !(options.signal instanceof AbortSignal))
      throw new Error('Unexpected limits request');
    if (url === 'https://api2.cursor.sh/auth/exchange_user_api_key') {
      if (headers.get('authorization') !== 'Bearer fixture-key')
        throw new Error('Unexpected limits exchange credential');
      exchanges++;
      if (exchanges === 1) return new Response('Unauthorized', { status: 401 });
      if (exchanges === 2) return new Response('{"code":"unauthenticated"}', {
        status: 403,
        statusText: 'Forbidden',
        headers: { 'content-type': 'application/json' }
      });
      return Response.json({ accessToken: 'fixture-access-token' });
    }
    if (headers.get('connect-protocol-version') !== '1' ||
        headers.get('authorization') !== 'Bearer fixture-access-token')
      throw new Error('Unexpected dashboard headers');
    switch (url) {
      case 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe':
        return Response.json(dashboard.me);
      case 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage':
        if (exchanges === 4) return new Response('{"code":"unauthenticated"}', {
          status: 401,
          statusText: 'Unauthorized',
          headers: { 'content-type': 'application/json' }
        });
        if (exchanges === 5) return new Promise((_, reject) => {
          const marker = join(directory, 'limits-abort');
          options.signal.addEventListener('abort', () => {
            writeFileSync(marker, 'aborted');
            reject(options.signal.reason);
          }, { once: true });
          writeFileSync(marker, 'started');
        });
        return Response.json(dashboard.currentPeriodUsage);
      default:
        throw new Error('Unexpected dashboard path');
    }
  };
}
const state = { ready: false, sends: 0, interruptedLogin: null, finishRetry: null };
const loginUrl = 'https://cursor.com/loginDeepControl?challenge=Ch4ll&uuid=u1&mode=login&code=true&state=S0meState&code_challenge=Ch4ll&code_challenge_method=S256';
export class Cursor {
  static auth = {
    status: async () => {
      if ('${mode}' === 'silent') return new Promise(() => {});
      const ready = state.ready;
      state.finishRetry?.();
      state.finishRetry = null;
      return ready ? { status: 'logged-in', email: 'a@b.c', ...('${mode}' === 'status-secret' ? { apiKey: 'secret-key-123' } : {}) } : { status: 'logged-out' };
    },
    login: async ({ onLoginUrl, signal, openBrowser, apiKeyName, store }) => {
      if (
        openBrowser !== false ||
        typeof apiKeyName !== 'string' ||
        apiKeyName.length === 0 ||
        store !== undefined
      )
        throw new Error('wrong login');
      if ('${mode}' === 'login-exit') process.exit(79);
      writeFileSync(join(directory, 'login-api-key-name'), apiKeyName);
      if ('${mode}' === 'login-stuck-before-link' || '${mode}' === 'login-stuck-after-link') {
        if (state.interruptedLogin === null) {
          if ('${mode}' === 'login-stuck-after-link') onLoginUrl(loginUrl);
          return new Promise(resolve => {
            state.interruptedLogin = () => {
              if (!signal.aborted) throw new Error('Previous sign-in was not aborted');
              onLoginUrl('https://cursor.com/late-link');
              resolve({ apiKey: 'SECRET_STAND_IN_KEY' });
            };
          });
        }
        state.interruptedLogin();
        onLoginUrl(loginUrl);
        await new Promise(resolve => { state.finishRetry = resolve; });
      } else {
        onLoginUrl(loginUrl);
      }
      if ('${mode}' === 'login-fails') throw new Error('sensitive SDK login details');
      if ('${mode}' === 'cancel') await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new AuthenticationError()), { once: true }));
      state.ready = true;
      return { apiKey: 'SECRET_STAND_IN_KEY', email: 'test@example.com' };
    }
  };
  static models = { list: async () => [{ id: 'grok-4.7', displayName: 'Grok 4.7', parameters: [{ id: 'effort', values: [{value:'low'}, {value:'high'}] }], variants: [{displayName:'Low',params:[{id:'effort',value:'low'}],isDefault:true}] }, { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' }] };
}
export class Agent {
  static async create(options) { await appendFile(join(directory, 'vendor-calls'), 'create\\n'); if ('${mode}' === 'mcp' && options.mcpServers?.research?.command !== 'search-cli') throw new Error('MCP missing'); await writeFile(join(directory, 'pid'), String(process.pid)); return new Agent(options); }
  static async resume(id, options) { await appendFile(join(directory, 'vendor-calls'), 'resume\\n'); if ('${mode}' === 'resume' && id !== 'vendor-session') throw new Error('wrong resume'); return new Agent(options); }
  static async disposeLocalStores() {}
  constructor(options) { this.agentId = 'vendor-session'; this.options = options; }
  async getUsage() { if ('${mode}' === 'usage-fails') throw new Error('unavailable'); return this.finished ? { usage:{inputTokens:12,outputTokens:8,totalTokens:20,cacheReadTokens:2,cacheWriteTokens:0}, cost:{chargedCents:25,rawCostCents:30}, runs:[{runId:'turn-one',usage:{inputTokens:12,outputTokens:8,totalTokens:20,cacheReadTokens:2,cacheWriteTokens:0},cost:{chargedCents:25,rawCostCents:30}}] } : {usage:{inputTokens:0,outputTokens:0,totalTokens:0,cacheReadTokens:0,cacheWriteTokens:0},cost:{chargedCents:0,rawCostCents:0},runs:[]}; }
  async send(text, { onDelta, local, model: selected }) {
    await writeFile(join(directory, 'send-' + ++state.sends + '.json'), JSON.stringify(selected));
    await appendFile(join(directory, 'vendor-calls'), 'send\\n');
    const turn = state.sends;
    const model = selected.id;
    const updates = [
      { type: 'text-delta', text: '${mode}' === 'resume' ? text : 'Hello' },
      { type: 'thinking-delta', text: 'Thinking' },
      { type: 'thinking-completed', thinkingDurationMs: 1 },
      { type: 'tool-call-started', callId: 'call1', toolCall: { type: 'edit', args: {path:'/tmp/file.ts'} } },
      { type: 'tool-call-completed', callId: 'call1', toolCall: { type: 'edit', args: {path:'/tmp/file.ts'}, result: { status:'success', value:{diffString:'-a\\n+b', linesAdded:1, linesRemoved:1} } } },
      { type: 'text-delta', text: 'After' },
      { type: 'step-completed', stepId:1, stepDurationMs:1 },
      { type: 'turn-ended', usage: {inputTokens:12, outputTokens:8, cacheReadTokens:2, cacheWriteTokens:0} }
    ];
    return {
      steer: async text => text === 'deliver' ? 'complete_delivered' : 'revert_to_followup',
      cancel: async () => { this.cancelled = true; if ('${mode}' === 'second-long') this.finish?.(); if ('${mode}' === 'long') { await writeFile(join(directory, 'cancelled'), 'yes'); this.finish?.(); } },
      wait: async () => {
        if ('${mode}' === 'long') await new Promise(resolve => { this.finish = resolve; });
        if ('${mode}' === 'second-long' && turn > 1) await new Promise(resolve => { this.finish = resolve; });
        if ('${mode}' === 'result-rate') { await new Promise(resolve => setTimeout(resolve, 10)); return {status:'failed',error:{name:'RateLimitError',code:'rate_limit',rateLimit:{reset:4102444800}}}; }
        if (['host', 'helper', 'host-pending'].includes('${mode}')) {
          const helper = '${mode}' === 'helper';
          if (helper) await onDelta({update: { type:'tool-call-started', callId:'task1', toolCall:{type:'task', args:{description:'helper'}} }});
          const started = { type:'tool-call-started', callId:'host-call', toolCall:{type:'mcp', args:{providerIdentifier:'custom-user-tools', toolName:'lookup', args:{id:'42'}}} };
          await onDelta({update: helper ? {type:'tool-call-delta', callId:'task1', taskUpdate:started} : started});
          const result = await local.customTools.lookup.execute({id:'42'}, {toolCallId:'host-call', sessionId:helper ? 'child-session' : 'vendor-session'});
          await onDelta({update:{type:'text-delta',text:result.content[0].text}});
          await onDelta({update:{type:'tool-call-completed', callId:'host-call', toolCall:{type:'mcp', args:started.toolCall.args, result:{status:result.isError ? 'error' : 'success'}}}});
          return {status:this.cancelled ? 'cancelled' : 'finished'};
        }
        for (const update of updates) await onDelta({update}); await new Promise(resolve => setTimeout(resolve, 100));
        if ('${mode}' === 'auth-empty') throw new AuthenticationError();
        if ('${mode}' === 'rate-grok' && model.startsWith('grok-')) throw new RateLimitError();
        if ('${mode}' === 'rate-other' && !model.startsWith('grok-')) throw new RateLimitError();
        this.finished = true; return { status: this.cancelled ? 'cancelled' : 'finished' }; }
    };
  }
  close() {}
}
`
  )
}
