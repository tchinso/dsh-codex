import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureCodex, findExistingLauncher } from '../src/codex-install.mjs';

test('finds an npm global launcher without executing its command shim', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-launcher-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'node_modules', '@openai', 'codex', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'codex.js'), '');
  await writeFile(join(dir, 'codex.cmd'), '@echo off');
  const launcher = await findExistingLauncher({ env: { PATH: dir } });
  assert.equal(launcher.prefix[0], join(bin, 'codex.js'));
});

test('concurrent waiters share installation and one cancellation does not stop the other', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-install-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let release, started, count = 0;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const runInstaller = async ({ base, signal }) => {
    count++; started();
    await new Promise((resolve, reject) => { release = resolve; signal.addEventListener('abort', () => reject(new Error('shared install aborted')), { once: true }); });
    const bin = join(base, 'node_modules', '@openai', 'codex', 'bin');
    await mkdir(bin, { recursive: true }); await writeFile(join(bin, 'codex.js'), '');
  };
  const firstController = new AbortController();
  const args = { installDir: dir, env: { PATH: '' }, runInstaller };
  const first = ensureCodex({ ...args, signal: firstController.signal });
  await startedPromise;
  const second = ensureCodex(args);
  await new Promise(resolve => setImmediate(resolve));
  firstController.abort();
  await assert.rejects(first, /cancelled/);
  release();
  assert.match((await second).prefix[0], /codex\.js$/);
  assert.equal(count, 1);
});

test('reinstalls an incomplete package and reuses only a completed install', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-partial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'node_modules', '@openai', 'codex', 'bin');
  await mkdir(bin, { recursive: true }); await writeFile(join(bin, 'codex.js'), 'partial');
  let installs = 0;
  const args = { installDir: dir, env: { PATH: '' }, runInstaller: async () => { installs++; } };
  await ensureCodex(args);
  await ensureCodex(args);
  assert.equal(installs, 1);
});
