import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const execFileAsync = promisify(execFile);
const secretPath = /(^|[\\/])(?:\.env(?:\..*)?|\.git|node_modules|vendor|dist|build|coverage|\.next|\.venv|venv|__pycache__)(?:[\\/]|$)|(?:^|[\\/])(?:id_rsa|id_ed25519|credentials|secrets?)(?:\.[^\\/]*)?$|\.(?:pem|key|p12|pfx|keystore)$/i;

async function git(cwd, args) {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat' },
    });
    return stdout;
  } catch { return null; }
}

export async function collectWorkspace(workspace, affectedFiles = []) {
  const root = await git(workspace, ['rev-parse', '--show-toplevel']);
  if (root === null) {
    const paths = affectedFiles.filter(p => typeof p === 'string' && !secretPath.test(p));
    const text = `Non-Git workspace. Relevant files reported by DSH: ${JSON.stringify(paths)}. Inspect these files directly.`;
    return { text, fingerprint: createHash('sha256').update(text).digest('hex') };
  }
  const [status, staged, unstaged, untracked, stagedPatch, unstagedPatch] = await Promise.all([
    git(workspace, ['status', '--short', '--untracked-files=normal']),
    git(workspace, ['diff', '--cached', '--stat', '--no-ext-diff']),
    git(workspace, ['diff', '--stat', '--no-ext-diff']),
    git(workspace, ['ls-files', '--others', '--exclude-standard', '-z']),
    git(workspace, ['diff', '--cached', '--no-ext-diff', '--no-textconv']),
    git(workspace, ['diff', '--no-ext-diff', '--no-textconv']),
  ]);
  const safeLines = (status ?? '').split('\n').filter(line => line && !secretPath.test(line.slice(3)));
  const safeStats = value => value === null ? '(unavailable)' : value.split('\n').filter(line => !secretPath.test(line.trim().split(' | ')[0])).join('\n');
  const safeUntracked = (untracked ?? '').split('\0').filter(path => path && !secretPath.test(path));
  // Diff contents can contain credentials in otherwise ordinary files. Give the planner
  // paths and statistics instead; it can inspect targeted changes in the sandbox.
  const text = [
    'Git workspace state (sensitive paths excluded; file contents are not forwarded):',
    `Status:\n${status === null ? '(unavailable)' : safeLines.join('\n') || '(clean or sensitive paths excluded)'}`,
    `Staged diff summary:\n${safeStats(staged)}`,
    `Unstaged diff summary:\n${safeStats(unstaged)}`,
    `Untracked paths:\n${safeUntracked.join('\n') || '(none)'}`,
    'Inspect the relevant staged and unstaged diffs directly. Do not read secrets, .env files, dependencies, or unrelated artifacts.',
  ].join('\n\n');
  // Patches are hashed locally for progress detection; their contents are never
  // sent in the prompt. Very large patches fall back to status/stat summaries.
  return { text, fingerprint: createHash('sha256').update([status, staged, unstaged, untracked, stagedPatch, unstagedPatch].join('\0')).digest('hex') };
}
