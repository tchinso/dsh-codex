import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkflow } from '../src/workflow.mjs';
import { collectWorkspace } from '../src/context-collector.mjs';

const planResult = plan => JSON.stringify({ status: 'ready', plan, reason: '', inspected_files: ['src/index.js'] });

test('delegates decisions and retains read-only planning for the same session', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-x-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const workflow = createWorkflow({}, {
    collectWorkspace: async () => ({ text: 'working tree', fingerprint: 'state' }),
    runCodex: async options => {
      calls.push(options);
      return { sessionId: options.sessionId || 'x-thread', text: options.sessionId ? 'finished' : planResult('work done') };
    },
  });
  const context = { workspace: dir, sessionId: 'session' };
  await workflow.plan({ request: '/dsh-codex task' }, { ...context, newTask: true });
  const report = { blocker: 'b', completedSteps: 'done', affectedFiles: [], completedChecks: 'none', attemptedSolutions: 'none', unresolvedDecisions: 'choose' };
  await workflow.replan(report, context);
  assert.equal(calls[0].sandbox, undefined);
  assert.equal(calls[1].sandbox, undefined);
  assert.equal(calls[1].sessionId, 'x-thread');
  assert.match(calls[0].prompt, /Codex makes the technical decisions/);
  assert.match(calls[0].prompt, /Do not modify files or invoke DSH/);
  assert.match(calls[1].prompt, /Codex makes the technical decisions/);
  assert.match(calls[1].prompt, /do not launch DSH or modify project files/);
});

test('planning and replanning keep sessions isolated and preserve task details', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh codex 한글 '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const runCodex = async options => {
    calls.push(options);
    return { sessionId: options.sessionId || `thread-${calls.length}`, text: options.sessionId ? `answer ${calls.length}` : planResult(`answer ${calls.length}`) };
  };
  const collectWorkspace = async () => ({ text: 'current diff summary', fingerprint: 'unchanged' });
  const workflow = createWorkflow({ planningEffort: 'max', replanningEffort: 'max' }, { runCodex, collectWorkspace });
  const a = { workspace: dir, sessionId: 'session-a' };
  const b = { workspace: dir, sessionId: 'session-b' };
  await assert.rejects(workflow.plan({ request: 'ordinary' }, a), /No active/);
  const plan = await workflow.plan({ request: '$dsh-codex 정확한 요청', context: 'prior decision' }, { ...a, newTask: true });
  assert.equal(plan.plan, 'answer 1');
  assert.equal(calls[0].reasoningEffort, 'max');
  assert.equal(calls[0].timeoutMs, 1500000);
  assert.match(calls[0].outputSchema, /plan\.schema\.json$/);
  assert.match(calls[0].prompt, /\$dsh-codex 정확한 요청/);
  assert.match(calls[0].prompt, /prior decision/);
  await workflow.plan({ request: 'other task' }, { ...b, newTask: true });
  assert.equal((await workflow.plan({ request: '$dsh-codex 정확한 요청' }, a)).plan, 'answer 1');
  const report = { blocker: 'API missing', completedSteps: 'built X', affectedFiles: 'x.js', errors: 'not found', completedChecks: 'test passed', attemptedSolutions: 'checked API', unresolvedDecisions: 'choose replacement' };
  const revised = await workflow.replan(report, a);
  assert.equal(revised.instructions, 'answer 3');
  assert.equal(calls[2].sessionId, 'thread-1');
  assert.equal(calls[2].reasoningEffort, 'max');
  assert.match(calls[2].prompt, /current diff summary/);
  assert.match(calls[2].prompt, /test passed/);
  await assert.rejects(workflow.replan(report, a), /already been escalated/);
  await assert.rejects(workflow.replan({ ...report, blocker: 'API missing!' }, a), /already been escalated/);
  await workflow.finish({}, a);
  await assert.rejects(workflow.replan(report, a), /No active/);
  assert.equal((await workflow.plan({ request: 'other task' }, b)).plan, 'answer 2');
});

test('enforces limit, rejects concurrent calls, and cancels on dispose', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-workflow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const collectWorkspace = async () => ({ text: '', fingerprint: 'a' });
  const workflow = createWorkflow({ maxReplans: 0 }, { collectWorkspace, runCodex: async () => ({ sessionId: 'thread', text: planResult('plan') }) });
  const context = { workspace: dir, sessionId: 's' };
  await workflow.plan({ request: 'task' }, { ...context, newTask: true });
  const report = { blocker: 'b', completedSteps: 'x', affectedFiles: 'x', completedChecks: 'x', attemptedSolutions: 'x', unresolvedDecisions: 'x' };
  await assert.rejects(workflow.replan(report, context), /limit/);
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const pendingWorkflow = createWorkflow({}, { collectWorkspace, runCodex: ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }); started();
  }) });
  const pending = pendingWorkflow.plan({ request: 'task' }, { ...context, newTask: true });
  await startedPromise;
  await assert.rejects(pendingWorkflow.plan({ request: 'new' }, { ...context, newTask: true }), /already running/);
  pendingWorkflow.dispose();
  await assert.rejects(pending, /cancelled/);
});

test('cancelled replan can retry the same blocker without consuming its limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-replan-cancel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  let replans = 0;
  const workflow = createWorkflow({ maxReplans: 1 }, {
    collectWorkspace: async () => ({ text: '', fingerprint: 'same' }),
    runCodex: async ({ sessionId, signal }) => {
      if (!sessionId) return { sessionId: 'thread', text: planResult('plan') };
      if (++replans === 1) return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        started();
      });
      return { sessionId, text: 'revised plan' };
    },
  });
  const context = { workspace: dir, sessionId: 's' };
  const report = { blocker: 'b', completedSteps: 'x', affectedFiles: [], completedChecks: 'x', attemptedSolutions: 'x', unresolvedDecisions: 'x' };
  await workflow.plan({ request: 'task' }, { ...context, newTask: true });
  const controller = new AbortController();
  const pending = workflow.replan(report, { ...context, signal: controller.signal });
  await startedPromise;
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal((await workflow.replan(report, context)).instructions, 'revised plan');
  assert.equal(replans, 2);
});

test('a failed replan still consumes its limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-replan-fail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workflow = createWorkflow({ maxReplans: 1 }, {
    collectWorkspace: async () => ({ text: '', fingerprint: 'same' }),
    runCodex: async ({ sessionId }) => {
      if (!sessionId) return { sessionId: 'thread', text: planResult('plan') };
      throw new Error('failed');
    },
  });
  const context = { workspace: dir, sessionId: 's' };
  const report = { blocker: 'b', completedSteps: 'x', affectedFiles: [], completedChecks: 'x', attemptedSolutions: 'x', unresolvedDecisions: 'x' };
  await workflow.plan({ request: 'task' }, { ...context, newTask: true });
  await assert.rejects(workflow.replan(report, context), /failed/);
  await assert.rejects(workflow.replan(report, context), /limit/);
});

test('collects Git and non-Git state without forwarding sensitive file contents', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-space-한글-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.match((await collectWorkspace(dir, ['src/a.js'])).text, /Non-Git/);
  execFileSync('git', ['init', '-q', dir]);
  await writeFile(join(dir, '.env'), 'VERY_SECRET_VALUE');
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'new.js'), 'const answer = 42');
  const state = await collectWorkspace(dir);
  assert.match(state.text, /src\/new.js/);
  assert.doesNotMatch(state.text, /VERY_SECRET_VALUE|\?\? \.env/);
});

test('editable prompt overrides are read on each call', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const promptFile = join(dir, 'plan.md');
  await writeFile(promptFile, 'CUSTOM PLANNING');
  const seen = [];
  const workflow = createWorkflow({ planPromptPath: promptFile }, {
    collectWorkspace: async () => ({ text: '', fingerprint: '' }),
    runCodex: async opts => { seen.push(opts.prompt); return { sessionId: 't', text: planResult('plan') }; },
  });
  await workflow.plan({ request: 'task' }, { workspace: dir, sessionId: 's', newTask: true });
  assert.match(seen[0], /^CUSTOM PLANNING/);
  assert.match(seen[0], /Read the relevant existing source files/);
});

test('does not accept blocked, uninspected, empty, or malformed plans', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plan-validation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const responses = [
    [JSON.stringify({ status: 'blocked', plan: '', reason: 'file access denied', inspected_files: [] }), /file access denied/],
    [JSON.stringify({ status: 'ready', plan: 'guessed plan', reason: '', inspected_files: [] }), /did not confirm inspecting/],
    [JSON.stringify({ status: 'ready', plan: '', reason: '', inspected_files: ['src/a.js'] }), /did not confirm inspecting/],
    ['not JSON', /invalid structured plan/],
  ];
  for (const [text, expected] of responses) {
    const workflow = createWorkflow({}, {
      collectWorkspace: async () => ({ text: '', fingerprint: '' }),
      runCodex: async () => ({ sessionId: 'thread', text }),
    });
    await assert.rejects(workflow.plan({ request: 'task' }, { workspace: dir, sessionId: 's', newTask: true }), expected);
    await assert.rejects(workflow.plan({ request: 'task' }, { workspace: dir, sessionId: 's' }), /No active/);
  }
});

test('supports distinct decision checkpoints and honors the replan limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-x-decisions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const workflow = createWorkflow({ maxReplans: 2 }, {
    collectWorkspace: async () => ({ text: 'non-Git workspace', fingerprint: 'unchanged' }),
    runCodex: async options => { calls.push(options); return { sessionId: options.sessionId || 'thread', text: options.sessionId ? 'instructions' : planResult('plan') }; },
  });
  const context = { workspace: dir, sessionId: 's' };
  await workflow.plan({ request: 'task' }, { ...context, newTask: true });
  const report = { blocker: 'checkpoint', completedSteps: 'done', affectedFiles: [], completedChecks: 'none', attemptedSolutions: 'none', unresolvedDecisions: 'choose API' };
  await workflow.replan(report, context);
  await assert.rejects(workflow.replan(report, context), /already been escalated/);
  await workflow.replan({ ...report, unresolvedDecisions: 'choose error handling' }, context);
  await assert.rejects(workflow.replan({ ...report, unresolvedDecisions: 'choose tests' }, context), /limit/);
  assert.equal(calls.length, 3);
});

test('diagnostic reports partial results when a Codex preflight fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-diagnostic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workflow = createWorkflow({ model: 'test-model', planningEffort: 'low', replanningEffort: 'high' }, {
    runCodex: async options => {
      assert.equal(options.model, 'test-model');
      assert.equal(options.reasoningEffort, 'low');
      options.diagnostic({ authentication: 'ok', cli: 'available', sandbox: 'elevated', sandboxReady: false });
      throw new Error('Codex Windows sandbox is not ready.');
    },
  });
  const result = await workflow.test({}, { workspace: dir, sessionId: 's' });
  assert.equal(result.authentication, 'ok');
  assert.equal(result.connection, 'unknown');
  assert.equal(result.sandboxReady, false);
  assert.equal(result.model, 'test-model');
  assert.equal(result.planningEffort, 'low');
  assert.equal(result.replanningEffort, 'high');
  assert.match(result.error, /sandbox is not ready/);
});
