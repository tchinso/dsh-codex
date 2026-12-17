import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { runCodex } from '../src/codex-client.mjs';

const thread = '01900000-0000-7000-8000-000000000001';
const workspace = process.cwd();
function fakeSpawn({ servers = {}, mode = 'ok', slow = false, nonUser = false, readiness = 'ready', windowsSandbox = 'elevated', service = 'enabled' } = {}) {
  const calls = [];
  const spawn = (_command, args, options) => {
    const p = new EventEmitter();
    p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
    if (/[\\/](reg|sc)\.exe$/i.test(_command)) {
      queueMicrotask(() => {
        if (service === 'unknown') return p.emit('close', 1);
        p.stdout.write(/reg\.exe$/i.test(_command) ? `Start    REG_DWORD    ${service === 'enabled' ? '0x3' : '0x4'}` : `STATE : ${service === 'running' ? '4 RUNNING' : '1 STOPPED'}`);
        p.emit('close', 0);
      });
      return p;
    }
    calls.push({ args, options });
    let input = '';
    p.stdin.on('data', chunk => { input += chunk; });
    const send = obj => p.stdout.write(JSON.stringify(obj) + '\n');
    if (args[0] === 'login') {
      p.stdin.on('end', () => queueMicrotask(() => { p.stderr.write('Logged in using ChatGPT'); p.emit('close', 0); }));
    } else if (args.includes('app-server')) {
      p.stdin.on('data', () => {
        if (input.includes('"id":1') && !p.initialized) { p.initialized = true; queueMicrotask(() => send({ id: 1, result: {} })); }
        if (input.includes('"id":2') && !p.checked) { p.checked = true; queueMicrotask(() => send({ id: 2, result: { config: { mcp_servers: servers, model_provider: 'openai', model: 'example-model', windows: { sandbox: windowsSandbox }, features: Object.fromEntries(['plugins', 'apps', 'hooks', 'browser_use', 'computer_use', 'multi_agent'].map(name => [name, false])) }, origins: Object.keys(servers).length ? { mcp_servers: { name: { type: nonUser ? 'system' : 'user' } } } : {}, layers: [{ name: { type: nonUser ? 'system' : 'user' }, config: { mcp_servers: servers } }] } })); }
        if (input.includes('"id":3') && !p.readyChecked) { p.readyChecked = true; queueMicrotask(() => send({ id: 3, result: { status: readiness } })); }
      });
    } else if (!slow) {
      p.stdin.on('end', () => queueMicrotask(() => {
        if (mode === 'auth') { p.stderr.write('401 unauthorized'); p.emit('close', 1); return; }
        send({ type: 'thread.started', thread_id: thread });
        send({ type: 'item.completed', item: { type: 'reasoning', text: 'private' } });
        send({ type: 'item.completed', item: { type: 'agent_message', text: 'Complete plan' } });
        send({ type: 'turn.completed' }); p.emit('close', 0);
      }));
    }
    return p;
  };
  return { calls, spawn };
}
test('diagnostic checks login independently when the sandbox fails', { skip: process.platform !== 'win32' }, async () => {
  const f = fakeSpawn({ readiness: 'updateRequired', service: 'running' });
  const status = {};
  await assert.rejects(runCodex({ workspace, prompt: 'test', command: 'test-codex', spawn: f.spawn, diagnostic: value => Object.assign(status, value) }), /sandbox is not ready/);
  assert.equal(status.authentication, 'ok');
  assert.equal(status.cli, 'available');
  assert.equal(status.secondaryLogon, 'running');
  assert.equal(status.sandboxReady, false);
  assert.equal(status.model, 'example-model');
  assert.equal(status.connection, undefined);
});
test('diagnostic retains login status when configuration is rejected', async () => {
  const f = fakeSpawn({ servers: { forbidden: {} }, nonUser: true });
  const status = {};
  await assert.rejects(runCodex({ workspace, prompt: 'test', command: 'test-codex', spawn: f.spawn, diagnostic: value => Object.assign(status, value) }), /MCP configuration/);
  assert.equal(status.cli, 'available');
  assert.equal(status.authentication, 'ok');
  assert.equal(status.connection, undefined);
});
test('diagnostic reports a missing CLI without installing it', async () => {
  let installations = 0;
  const status = {};
  const spawn = () => {
    const p = new EventEmitter();
    p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
    queueMicrotask(() => p.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' })));
    return p;
  };
  await assert.rejects(runCodex({ workspace, prompt: 'test', command: 'missing', spawn, install: async () => { installations++; }, diagnostic: value => Object.assign(status, value) }), /not found/);
  assert.equal(status.cli, 'not found');
  assert.equal(status.authentication, 'unknown');
  assert.equal(installations, 0);
});
test('diagnostic reports a disabled and stopped service accurately', { skip: process.platform !== 'win32' }, async () => {
  const f = fakeSpawn({ service: 'disabled' });
  const status = {};
  await assert.rejects(runCodex({ workspace, prompt: 'test', command: 'test-codex', spawn: f.spawn, diagnostic: value => Object.assign(status, value) }), /Secondary Logon/);
  assert.equal(status.secondaryLogon, 'stopped');
  assert.equal(status.connection, undefined);
});
test('uses JSON events, stdin, read-only sandbox, isolated config and exact resume', async () => {
  const f = fakeSpawn();
  const result = await runCodex({ workspace, prompt: 'Exact task 한글', sessionId: thread, spawn: f.spawn });
  assert.deepEqual(result, { sessionId: thread, text: 'Complete plan' });
  const args = f.calls[1].args;
  assert.ok(args.includes('--ignore-user-config'));
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args[args.indexOf('resume') + 1], thread);
  assert.equal(args[args.indexOf('--model') + 1], 'example-model');
  if (process.platform === 'win32') assert.ok(args.includes('windows.sandbox="elevated"'));
  assert.ok(!args.includes('Exact task 한글'));
});
test('passes an absolute output schema to the Codex CLI', async () => {
  const f = fakeSpawn();
  const outputSchema = path.resolve('prompts', 'plan.schema.json');
  await runCodex({ workspace, prompt: 'task', outputSchema, spawn: f.spawn });
  const args = f.calls[1].args;
  assert.equal(args[args.indexOf('--output-schema') + 1], outputSchema);
  await assert.rejects(runCodex({ workspace, prompt: 'task', outputSchema: 'relative.json', spawn: f.spawn }), /output schema path/);
});
test('passes supported reasoning efforts to Codex unchanged', async () => {
  for (const reasoningEffort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
    const f = fakeSpawn();
    await runCodex({ workspace, prompt: 'task', reasoningEffort, spawn: f.spawn });
    assert.ok(f.calls[1].args.includes(`model_reasoning_effort="${reasoningEffort}"`));
  }
  await assert.rejects(runCodex({ workspace, prompt: 'task', reasoningEffort: 'max"\ninjected=true' }), /Unsupported Codex reasoning effort/);
});
test('fails before planning if a non-user layer configures MCP', async () => {
  const f = fakeSpawn({ servers: { external: {} }, nonUser: true });
  await assert.rejects(runCodex({ workspace, prompt: 'task', spawn: f.spawn }), /MCP configuration/);
  assert.equal(f.calls.length, 1);
});
test('permits user-only MCP configuration omitted by exec', async () => {
  const f = fakeSpawn({ servers: { external: {} } });
  assert.equal((await runCodex({ workspace, prompt: 'task', spawn: f.spawn })).text, 'Complete plan');
});
test('fails before planning when the Windows sandbox is not ready', { skip: process.platform !== 'win32' }, async () => {
  const f = fakeSpawn({ readiness: 'updateRequired' });
  await assert.rejects(runCodex({ workspace, prompt: 'task', spawn: f.spawn }), /sandbox is not ready/);
  assert.equal(f.calls.length, 1);
});
test('detects a disabled and stopped Secondary Logon service before running Codex', { skip: process.platform !== 'win32' }, async () => {
  for (const readiness of ['ready', 'updateRequired']) {
    const f = fakeSpawn({ service: 'disabled', readiness });
    await assert.rejects(runCodex({ workspace, prompt: 'task', spawn: f.spawn }), /Secondary Logon.*Set-Service/);
    assert.equal(f.calls.length, 1);
  }
});
test('does not block on a running service or an unknown service state', { skip: process.platform !== 'win32' }, async () => {
  for (const service of ['running', 'unknown']) {
    const f = fakeSpawn({ service });
    assert.equal((await runCodex({ workspace, prompt: 'task', spawn: f.spawn })).text, 'Complete plan');
  }
});
test('does not require Secondary Logon for an unelevated sandbox', { skip: process.platform !== 'win32' }, async () => {
  const f = fakeSpawn({ service: 'disabled', windowsSandbox: 'unelevated' });
  assert.equal((await runCodex({ workspace, prompt: 'task', spawn: f.spawn })).text, 'Complete plan');
});
test('preserves the selected Windows sandbox mode', { skip: process.platform !== 'win32' }, async () => {
  for (const windowsSandbox of ['elevated', 'unelevated']) {
    const f = fakeSpawn({ windowsSandbox });
    await runCodex({ workspace, prompt: 'task', spawn: f.spawn });
    assert.ok(f.calls[1].args.includes(`windows.sandbox="${windowsSandbox}"`));
  }
});
test('rejects missing or unsupported Windows sandbox selection without running Codex', { skip: process.platform !== 'win32' }, async () => {
  for (const windowsSandbox of [null, 'invalid']) {
    const f = fakeSpawn({ windowsSandbox });
    await assert.rejects(runCodex({ workspace, prompt: 'task', spawn: f.spawn }), /supported Codex Windows sandbox/);
    assert.equal(f.calls.length, 1);
  }
});
test('auth errors remain actionable without leaking output', async () => {
  const f = fakeSpawn({ mode: 'auth' });
  let installations = 0;
  await assert.rejects(runCodex({ workspace, prompt: 'task', spawn: f.spawn, install: async () => { installations++; } }), /authentication failed/);
  assert.equal(installations, 0);
});
test('timeout and cancellation interrupt calls', async () => {
  const f = fakeSpawn({ slow: true });
  await assert.rejects(runCodex({ workspace, prompt: 'task', spawn: f.spawn, timeoutMs: 20 }), /cancelled or timed out/);
});
test('installs only after a missing executable and retries with the returned launcher', async () => {
  const f = fakeSpawn();
  let installations = 0;
  const spawn = (command, args, options) => {
    if (command === 'codex.exe' || command === 'codex') {
      const p = new EventEmitter();
      p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough();
      queueMicrotask(() => p.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' })));
      return p;
    }
    return f.spawn(command, args, options);
  };
  const result = await runCodex({ workspace, prompt: 'task', spawn, install: async () => { installations++; return { file: process.execPath, prefix: ['launcher.js'] }; } });
  assert.equal(result.text, 'Complete plan');
  assert.equal(installations, 1);
  assert.equal(f.calls[0].options.env.ELECTRON_RUN_AS_NODE, '1');
});
