import { spawn as nodeSpawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { ensureCodex, findInstalledLauncher } from './codex-install.mjs';

// These switches also prevent plugin-bundled tools and hooks from escaping the
// command sandbox. Unsupported switches cause Codex to fail, not fall back.
const disabled = ['plugins', 'apps', 'hooks', 'browser_use', 'computer_use', 'multi_agent'];
const flags = disabled.flatMap(name => ['--disable', name]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const reasoningEfforts = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const efforts = new Set(reasoningEfforts);

function stop(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    // taskkill receives a numeric PID, never a command assembled from input.
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    const killer = nodeSpawn(exe, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => { try { child.kill(); } catch {} });
    killer.unref();
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }
}

function start(command, args, workspace, spawn) {
  const env = { ...process.env };
  // Do not silently select an environment API key over the existing login.
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  const file = typeof command === 'string' ? command : command.file;
  const prefix = typeof command === 'string' ? [] : command.prefix;
  if (typeof command !== 'string' && file === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  return spawn(file, [...prefix, ...args], { cwd: workspace, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
}

function spawnError(error) {
  if (error?.code === 'ENOENT') return Object.assign(new Error('Codex executable was not found.'), { code: 'CODEX_NOT_FOUND' });
  return new Error('Codex executable could not be started.');
}

function classify(message) {
  if (/unauthori[sz]ed|authentication|not logged in|login required|401|403/i.test(message)) return 'Codex authentication failed. Run codex login; for the private installation see the README login command.';
  if (/rate.limit|usage.limit|quota|429/i.test(message)) return 'Codex rate or usage limit reached. Try again later.';
  if (/model|reasoning.effort/i.test(message)) return 'Codex rejected the selected model or reasoning effort; verify your settings.';
  if (/sandbox/i.test(message)) return 'Codex could not establish its read-only sandbox. Check the local Codex sandbox setup.';
  return 'Codex failed. Check the Codex installation and run it independently to diagnose the problem.';
}

async function loginStatus(command, workspace, signal, spawn) {
  return new Promise(resolve => {
    let child, done = false, output = '';
    const finish = status => { if (done) return; done = true; clearTimeout(timer); signal.removeEventListener('abort', abort); if (child) stop(child); resolve(status); };
    const abort = () => finish({ authentication: 'unknown', cli: 'unknown' });
    const timer = setTimeout(abort, 5000);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    try { child = start(command, ['login', 'status'], workspace, spawn); } catch { return finish({ authentication: 'unknown', cli: 'unknown' }); }
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk.toString()).slice(-8192); });
    child.on('error', error => finish({ authentication: 'unknown', cli: error?.code === 'ENOENT' ? 'not found' : 'unknown' }));
    child.on('close', code => finish({ cli: 'available', authentication: /not logged in/i.test(output) ? 'not logged in' : code === 0 && /logged in/i.test(output) ? 'ok' : 'unknown' }));
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

// The elevated sandbox starts its worker with CreateProcessWithLogonW. A
// disabled and stopped Secondary Logon service makes that fail with 1058,
// although the app-server sandbox readiness check can still report ready.
// Treat inaccessible or unfamiliar query results as unknown, not as failure.
async function serviceQuery(file, args, signal, spawn) {
  return new Promise(resolve => {
    let child, output = '', done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (child && value === null) { try { child.kill(); } catch {} }
      resolve(value);
    };
    const abort = () => finish(null);
    const timer = setTimeout(() => finish(null), 3000);
    if (signal.aborted) return finish(null);
    signal.addEventListener('abort', abort, { once: true });
    try {
      child = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', file), args,
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.on('data', chunk => { output = (output + chunk.toString()).slice(-4096); });
      child.on('error', () => finish(null));
      child.on('close', code => finish(code === 0 ? output : null));
    } catch { finish(null); }
  });
}

async function checkSecondaryLogon(signal, spawn, diagnostic) {
  const config = await serviceQuery('reg.exe', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\seclogon', '/v', 'Start'], signal, spawn);
  if (diagnostic) {
    const status = await serviceQuery('sc.exe', ['query', 'seclogon'], signal, spawn);
    diagnostic({ secondaryLogon: /\bSTATE\s*:\s*4\s+RUNNING\b/i.test(status || '') ? 'running' : /\bSTATE\s*:\s*1\s+STOPPED\b/i.test(status || '') ? 'stopped' : 'unknown' });
  }
  if (!config || !/\bREG_DWORD\s+0x0*4\b/i.test(config)) return;
  const status = await serviceQuery('sc.exe', ['query', 'seclogon'], signal, spawn);
  if (status && /\bSTATE\s*:\s*1\s+STOPPED\b/i.test(status)) {
    throw new Error('Windows Secondary Logon (seclogon) is disabled and stopped; the elevated Codex sandbox cannot start commands. In administrator PowerShell, run Set-Service -Name seclogon -StartupType Manual and Start-Service -Name seclogon, then retry.');
  }
}

// config/read loads the effective project and managed config. Never log its
// result: it may include unrelated connection details or credentials.
async function checkConfig({ command, workspace, signal, spawn }) {
  return new Promise((resolve, reject) => {
    let child, done = false, pending = '', errText = '', defaults;
    const finish = (error, value) => { if (done) return; done = true; signal.removeEventListener('abort', abort); stop(child); error ? reject(error) : resolve(value); };
    const abort = () => finish(new Error('Codex operation cancelled or timed out.'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    try { child = start(command, ['app-server', ...flags], workspace, spawn); }
    catch (error) { return finish(spawnError(error)); }
    child.on('error', error => finish(spawnError(error)));
    child.on('close', () => finish(new Error('Codex configuration could not be checked safely. Update Codex and verify app-server support.')));
    child.stderr.on('data', chunk => { errText = (errText + chunk.toString()).slice(-8192); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      pending += chunk;
      if (pending.length > 8 * 1024 * 1024) return finish(new Error('Codex configuration response was too large to verify safely.'));
      let pos;
      while ((pos = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, pos); pending = pending.slice(pos + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error || !msg.result) return finish(new Error('Codex app-server initialization failed.'));
          child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
          child.stdin.write(JSON.stringify({ id: 2, method: 'config/read', params: { cwd: workspace, includeLayers: true } }) + '\n');
        } else if (msg.id === 2) {
          const config = msg.result?.config;
          if (msg.error || !config || !config.mcp_servers || typeof config.mcp_servers !== 'object' || Array.isArray(config.mcp_servers)) return finish(new Error('Codex did not return a verifiable effective MCP configuration.'));
          if (!config.features || disabled.some(name => config.features[name] !== false)) return finish(new Error('Codex could not disable external capabilities safely.'));
          // User config is explicitly excluded from the subsequent invocation.
          // Reject every project layer (including disabled layers, whose trust
          // can change when user config is omitted), and any non-user MCP.
          const layers = msg.result.layers;
          if (!Array.isArray(layers) || !layers.length || layers.some(layer => !layer?.name?.type || !layer.config || typeof layer.config !== 'object')) return finish(new Error('Codex did not return verifiable configuration layers.'));
          const unsafe = layers.some(layer => layer.name.type === 'project' || (layer.name.type !== 'user' && Object.keys(layer.config.mcp_servers || {}).length > 0));
          const userServers = layers.filter(layer => layer.name.type === 'user').flatMap(layer => Object.keys(layer.config.mcp_servers || {}));
          const origins = Object.entries(msg.result.origins || {}).filter(([key]) => key === 'mcp_servers' || key.startsWith('mcp_servers.'));
          if (unsafe || Object.keys(config.mcp_servers).some(name => !userServers.includes(name)) || (Object.keys(config.mcp_servers).length && (!origins.length || origins.some(([, origin]) => origin?.name?.type !== 'user')))) return finish(new Error('Codex has project or managed MCP configuration that cannot be safely isolated.'));
          if (config.model_provider && config.model_provider !== 'openai') return finish(new Error('The selected Codex provider cannot be safely preserved with isolated configuration.'));
          // The execution process ignores user config, so preserve the validated
          // Windows sandbox selection explicitly. Readiness alone does not select
          // a sandbox in that second process.
          if (process.platform === 'win32' && !['elevated', 'unelevated'].includes(config.windows?.sandbox)) return finish(new Error('Configure a supported Codex Windows sandbox (elevated or unelevated) before using this bridge.'));
          defaults = { model: typeof config.model === 'string' ? config.model : undefined,
            windowsSandbox: process.platform === 'win32' ? config.windows.sandbox : undefined };
          if (process.platform === 'win32') child.stdin.write(JSON.stringify({ id: 3, method: 'windowsSandbox/readiness', params: {} }) + '\n');
          else finish(null, defaults);
        } else if (msg.id === 3) {
          defaults.windowsReady = !msg.error && msg.result?.status === 'ready';
          finish(null, defaults);
        }
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'dsh-codex', version: '0.7.1' }, capabilities: {} } }) + '\n');
  });
}

async function execute({ command, workspace, prompt, sessionId, model, reasoningEffort, outputSchema, windowsSandbox, signal, spawn }) {
  return new Promise((resolve, reject) => {
    let child, done = false, pending = '', stderr = '', thread, message, completed = false, failed = false;
    const finish = (error, value) => { if (done) return; done = true; signal.removeEventListener('abort', abort); if (error) stop(child); error ? reject(error) : resolve(value); };
    const abort = () => finish(new Error('Codex operation cancelled or timed out.'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    const args = ['exec', '--json', '--ignore-user-config', '--sandbox', 'read-only', '--cd', workspace, '--skip-git-repo-check', ...flags, '-c', 'approval_policy="never"', '-c', `model_reasoning_effort="${reasoningEffort}"`];
    if (windowsSandbox) args.push('-c', `windows.sandbox="${windowsSandbox}"`);
    if (model) args.push('--model', model);
    if (outputSchema) args.push('--output-schema', outputSchema);
    if (sessionId) args.push('resume', sessionId, '-'); else args.push('-');
    try { child = start(command, args, workspace, spawn); } catch { return finish(new Error('Codex executable could not be started.')); }
    child.on('error', () => finish(new Error('Codex executable could not be started.')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      pending += chunk;
      if (pending.length > 64 * 1024 * 1024) return finish(new Error('Codex output exceeded the safety limit; no partial plan was returned.'));
      let pos;
      while ((pos = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, pos); pending = pending.slice(pos + 1);
        let event; try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'thread.started') thread = event.thread_id;
        if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') message = event.item.text;
        if (event.type === 'turn.completed') completed = true;
        if (event.type === 'turn.failed' || event.type === 'error') failed = true;
      }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-8192); });
    child.on('close', code => {
      if (code !== 0 || failed) return finish(new Error(classify(stderr)));
      if (!completed || !uuid.test(thread || '') || (sessionId && thread !== sessionId) || !message?.trim()) return finish(new Error('Codex returned an incomplete response or unexpected session identity; no plan was returned.'));
      finish(null, { sessionId: thread, text: message });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt, 'utf8');
  });
}

/** Invoke only the official local CLI. The optional spawn argument is for tests. */
let cachedLauncher;
export async function runCodex({ workspace, prompt, sessionId, model, reasoningEffort = 'high', outputSchema, timeoutMs = 1500000, signal, spawn = nodeSpawn, command, install = ensureCodex, diagnostic }) {
  if (!path.isAbsolute(workspace) || typeof prompt !== 'string' || !prompt.trim()) throw new Error('A workspace and nonempty prompt are required.');
  if (sessionId && !uuid.test(sessionId)) throw new Error('Invalid Codex session identity.');
  if (!efforts.has(reasoningEffort)) throw new Error('Unsupported Codex reasoning effort.');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid Codex timeout.');
  if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.startsWith('-'))) throw new Error('Invalid Codex model.');
  if (outputSchema !== undefined && (typeof outputSchema !== 'string' || !path.isAbsolute(outputSchema))) throw new Error('Invalid Codex output schema path.');
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    let launcher = command || cachedLauncher || (process.platform === 'win32' ? 'codex.exe' : 'codex');
    if (diagnostic && !command && !cachedLauncher) launcher = await findInstalledLauncher() || launcher;
    if (diagnostic) diagnostic(await loginStatus(launcher, workspace, controller.signal, spawn));
    let defaults;
    try { defaults = await checkConfig({ command: launcher, workspace, signal: controller.signal, spawn }); }
    catch (error) {
      if (error.code === 'CODEX_NOT_FOUND' && diagnostic) { diagnostic({ cli: 'not found' }); throw error; }
      if (error.code !== 'CODEX_NOT_FOUND' || command) throw error;
      // ENOENT can also mean that the working directory disappeared.
      const directory = await stat(workspace).catch(() => null);
      if (!directory?.isDirectory()) throw new Error('The DSH workspace is unavailable. Restore it and retry.');
      cachedLauncher = undefined;
      launcher = await install({ signal: controller.signal });
      defaults = await checkConfig({ command: launcher, workspace, signal: controller.signal, spawn });
      cachedLauncher = launcher;
    }
    diagnostic?.({ cli: 'available', model: model || defaults.model || null, sandbox: process.platform === 'win32' ? defaults.windowsSandbox : 'read-only', sandboxReady: process.platform === 'win32' ? defaults.windowsReady : 'not checked', secondaryLogon: process.platform === 'win32' && defaults.windowsSandbox === 'elevated' ? 'unknown' : 'not applicable' });
    if (process.platform === 'win32' && defaults.windowsSandbox === 'elevated') await checkSecondaryLogon(controller.signal, spawn, diagnostic);
    if (controller.signal.aborted) throw new Error('Codex operation cancelled or timed out.');
    if (process.platform === 'win32' && !defaults.windowsReady) throw new Error('Codex Windows sandbox is not ready. Complete or repair the Codex sandbox setup before using this bridge.');
    const result = await execute({ command: launcher, workspace, prompt, sessionId, model: model || defaults.model, reasoningEffort, outputSchema, windowsSandbox: defaults.windowsSandbox, signal: controller.signal, spawn });
    diagnostic?.({ connection: 'ok', authentication: 'ok' });
    return result;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
