import { access, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const script = fileURLToPath(new URL('./install-codex.ps1', import.meta.url));
let installInFlight;
const exists = async path => { try { await access(path); return true; } catch { return false; } };

export async function findExistingLauncher({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return undefined;
  for (const dir of (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    const shim = path.join(dir, 'codex.cmd');
    if (!await exists(shim)) continue;
    // npm's standard Windows shim points at its sibling node_modules tree.
    const standard = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (await exists(standard)) return { file: process.execPath, prefix: [standard] };
    // pnpm's generated shim may put its global package below another directory.
    // Only accept a quoted .js path ending in the official package entry point;
    // do not execute or evaluate the command file.
    const text = await readFile(shim, 'utf8');
    const match = text.match(/"(%~dp0[^"\r\n]*[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js)"/i);
    if (match) {
      const target = path.resolve(dir, match[1].replace(/^%~dp0[\\/]?/i, ''));
      if (await exists(target)) return { file: process.execPath, prefix: [target] };
    }
  }
  return undefined;
}

export async function findInstalledLauncher({ env = process.env, platform = process.platform } = {}) {
  const existing = await findExistingLauncher({ env, platform });
  if (existing || platform !== 'win32') return existing;
  const base = path.join(env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'dsh-codex', 'codex-cli');
  const launcher = path.join(base, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  return await exists(launcher) && await exists(path.join(base, '.dsh-codex-install-complete')) ? { file: process.execPath, prefix: [launcher] } : undefined;
}

export async function ensureCodex({ signal, env = process.env, installDir, runInstaller = runWindowsInstaller } = {}) {
  if (signal?.aborted) throw new Error('Codex installation cancelled or timed out.');
  if (installInFlight) return waitForInstall(installInFlight, signal);
  const existing = await findExistingLauncher({ env });
  if (existing) return existing;
  if (signal?.aborted) throw new Error('Codex installation cancelled or timed out.');
  if (process.platform !== 'win32') throw new Error('Codex CLI was not found. Install the official @openai/codex CLI and retry.');
  const base = installDir || path.join(env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'dsh-codex', 'codex-cli');
  const launcher = path.join(base, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const marker = path.join(base, '.dsh-codex-install-complete');
  if (!installInFlight) {
    const operation = { controller: new AbortController(), waiters: 0, settled: false };
    operation.promise = (async () => {
      await mkdir(base, { recursive: true });
      const lock = path.join(base, '.dsh-codex-install.lock');
      let handle;
      while (!handle) {
        if (operation.controller.signal.aborted) throw new Error('Codex installation cancelled or timed out.');
        try { handle = await open(lock, 'wx'); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          try { await delay(250, undefined, { signal: operation.controller.signal }); }
          catch { throw new Error('Codex installation cancelled or timed out.'); }
        }
      }
      try {
        if (!(await exists(launcher)) || !(await exists(marker))) {
          await runInstaller({ base, signal: operation.controller.signal, env });
          if (operation.controller.signal.aborted) throw new Error('Codex installation cancelled or timed out.');
          if (!await exists(launcher)) throw new Error('Codex CLI installation completed without its executable. Install @openai/codex manually and retry.');
          await writeFile(marker, 'ok\n');
        }
        if (!await exists(launcher)) throw new Error('Codex CLI installation completed without its executable. Install @openai/codex manually and retry.');
        return { file: process.execPath, prefix: [launcher] };
      } finally { await handle.close(); await unlink(lock); }
    })().finally(() => { operation.settled = true; if (installInFlight === operation) installInFlight = undefined; });
    installInFlight = operation;
  }
  return waitForInstall(installInFlight, signal);
}

async function waitForInstall(operation, signal) {
  operation.waiters++;
  let abort;
  try {
    if (!signal) return await operation.promise;
    if (signal.aborted) throw new Error('Codex installation cancelled or timed out.');
    return await Promise.race([operation.promise, new Promise((_, reject) => {
      abort = () => reject(new Error('Codex installation cancelled or timed out.'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    operation.waiters--;
    if (!operation.waiters && !operation.settled) operation.controller.abort();
  }
}

async function runWindowsInstaller({ base, signal, env }) {
  const executable = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Codex installation cancelled or timed out.'));
    let child, done = false, cancelled = false;
    const finish = error => { if (done) return; done = true; signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
    const abort = () => {
      cancelled = true;
      if (child?.pid) {
        const taskkill = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill()); killer.unref();
      } else finish(new Error('Codex installation cancelled or timed out.'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    try { child = spawn(executable, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, base], { env, windowsHide: true, stdio: 'ignore' }); }
    catch { return finish(new Error('Could not start the Codex installer. Install @openai/codex with npm and retry.')); }
    child.on('error', () => finish(new Error('Could not start the Codex installer. Install @openai/codex with npm and retry.')));
    child.on('close', code => finish(cancelled ? new Error('Codex installation cancelled or timed out.') : code === 0 ? undefined : new Error('Could not install Codex CLI. Check network access and npm or pnpm, then retry.')));
  });
}
