import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { collectWorkspace } from './context-collector.mjs';
import { runCodex } from './codex-client.mjs';

const defaultPlan = fileURLToPath(new URL('../prompts/plan.md', import.meta.url));
const planSchema = fileURLToPath(new URL('../prompts/plan.schema.json', import.meta.url));
const defaultReplan = fileURLToPath(new URL('../prompts/replan.md', import.meta.url));
const json = value => JSON.stringify(value ?? '', null, 2);
function parsePlan(text) {
  let result;
  try { result = JSON.parse(text); } catch { throw new Error('Codex returned an invalid structured plan.'); }
  if (!result || typeof result !== 'object' || Array.isArray(result) || !['ready', 'blocked'].includes(result.status) || typeof result.plan !== 'string' || typeof result.reason !== 'string' || !Array.isArray(result.inspected_files) || !result.inspected_files.every(file => typeof file === 'string' && file.trim())) throw new Error('Codex returned an invalid structured plan.');
  if (result.status === 'blocked') throw new Error(`Codex could not investigate the workspace: ${result.reason.trim() || 'No reason provided.'}`);
  if (!result.plan.trim() || result.inspected_files.length === 0) throw new Error('Codex did not confirm inspecting workspace files; no plan was accepted.');
  return result.plan;
}
const words = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
const similar = (left, right) => {
  if (!left.size || !right.size) return false;
  const common = [...left].filter(word => right.has(word)).length;
  return common / (left.size + right.size - common) >= 0.85;
};
const keyOf = async ({ sessionId, workspace }) => {
  if (!sessionId || !workspace) throw new Error('DSH did not provide a session and workspace; cannot isolate this task.');
  return `${sessionId}\0${await realpath(workspace)}`;
};

export function createWorkflow(config = {}, dependencies = {}) {
  const run = dependencies.runCodex ?? runCodex;
  const collect = dependencies.collectWorkspace ?? collectWorkspace;
  const states = new Map();
  const active = new Map();
  let disposed = false;

  async function exclusive(key, signal, action) {
    if (disposed) throw new Error('Plugin is unloading.');
    if (active.has(key)) throw new Error('A Codex call is already running for this task.');
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    active.set(key, controller);
    try { return await action(controller.signal); }
    finally { active.delete(key); signal?.removeEventListener('abort', abort); }
  }

  function options(workspace, prompt, sessionId, effort, signal) {
    return { workspace, prompt, sessionId, model: config.model || undefined,
      reasoningEffort: effort || 'high', timeoutMs: (config.timeoutSeconds ?? 1500) * 1000, signal };
  }

  return {
    async test(_args, context) {
      const key = await keyOf(context);
      return exclusive(key, context.signal, async signal => {
        const status = { cli: 'unknown', connection: 'unknown', authentication: 'unknown', model: config.model || null,
          planningEffort: config.planningEffort || 'high', replanningEffort: config.replanningEffort || 'high',
          sandbox: 'unknown', sandboxReady: 'unknown', secondaryLogon: 'unknown' };
        try {
          await run({ ...options(await realpath(context.workspace), 'Reply with OK.', undefined, config.planningEffort, signal), diagnostic: update => Object.assign(status, update) });
        } catch (error) {
          status.error = error instanceof Error ? error.message : 'Codex check failed.';
          if (/authentication failed/i.test(status.error)) status.authentication = 'failed';
        }
        return status;
      });
    },
    async plan(args, context) {
      const key = await keyOf(context);
      if (!context.newTask) {
        const state = states.get(key);
        if (!state) throw new Error('No active dsh-codex task. Invoke /dsh-codex or $dsh-codex explicitly first.');
        if (state.request !== args.request) throw new Error('The request does not match the active task.');
        return { status: 'planned', plan: state.plan };
      }
      if (typeof args.request !== 'string' || !args.request.trim()) throw new Error('The original user request is required.');
      return exclusive(key, context.signal, async signal => {
        states.delete(key);
        const workspace = await realpath(context.workspace);
        const [instructions, baseline] = await Promise.all([
          readFile(config.planPromptPath || defaultPlan, 'utf8'), collect(workspace),
        ]);
        const prompt = `${instructions}\n\nWorkspace: ${workspace}\n\nOriginal user request (verbatim):\n${args.request}\n\nRelevant conversation context:\n${json(args.context)}\n\nAdditional task constraints:\n${json(args.constraints)}\n\nInitial workspace state:\n${baseline.text}\n\nInvestigate the workspace directly. Read the relevant existing source files before making project-specific claims. Do not modify files or invoke DSH. Return JSON matching the output schema: status ready only if relevant workspace files were actually read, with their paths in inspected_files and the implementation plan in plan. If the workspace cannot be inspected or facts cannot be verified, return status blocked, the concrete reason in reason, an empty plan and any files actually inspected. Never invent file inspection.`;
        const result = await run({ ...options(workspace, prompt, undefined, config.planningEffort, signal), outputSchema: planSchema });
        if (!result?.sessionId || !result.text?.trim()) throw new Error('Codex returned an incomplete plan or no session ID.');
        const plan = parsePlan(result.text);
        states.set(key, { workspace, request: args.request, context: args.context, constraints: args.constraints,
          sessionId: result.sessionId, plan, baseline: baseline.text, replans: 0, blockers: [] });
        return { status: 'planned', plan };
      });
    },
    async replan(args, context) {
      const key = await keyOf(context);
      return exclusive(key, context.signal, async signal => {
        const state = states.get(key);
        if (!state) throw new Error('No active dsh-codex task.');
        if (!args.blocker?.trim() || !args.completedSteps || !args.affectedFiles || !args.completedChecks || !args.attemptedSolutions || !args.unresolvedDecisions) {
          throw new Error('Provide the blocker, completed steps, affected files, checks, attempted solutions, and unresolved decisions.');
        }
        if (state.replans >= (config.maxReplans ?? 15)) throw new Error('Replanning limit reached; preserve the work and ask the user how to proceed.');
        if (config.resume === false) throw new Error('Session resumption is disabled; cannot safely replan this task.');
        const [instructions, current] = await Promise.all([
          readFile(config.replanPromptPath || defaultReplan, 'utf8'),
          collect(state.workspace, Array.isArray(args.affectedFiles) ? args.affectedFiles : []),
        ]);
        const normalized = args.blocker.toLowerCase().replace(/\s+/g, ' ').trim();
        const terms = words(normalized);
        const decision = args.unresolvedDecisions.toLowerCase().replace(/\s+/g, ' ').trim();
        if (state.blockers.some(previous => previous.fingerprint === current.fingerprint && (previous.text === normalized || similar(previous.terms, terms)) && (previous.decision === decision))) throw new Error('This blocker has already been escalated without observable workspace progress. Ask the user how to proceed.');
        state.blockers.push({ text: normalized, terms, decision, fingerprint: current.fingerprint });
        state.replans++;
        const prompt = `${instructions}\n\nOriginal task:\n${state.request}\n\nRelevant context and constraints:\n${json({ context: state.context, constraints: state.constraints })}\n\nWorkspace: ${state.workspace}\n\nInitial workspace state:\n${state.baseline}\n\nCurrent workspace state:\n${current.text}\n\nBlocker report from DSH:\n${json(args)}\n\nReturn the decision, remaining implementation and verification steps, and explicitly say whether user input is required. Redispatch means returning instructions to this DSH agent; do not launch DSH or modify project files.`;
        try {
          const result = await run(options(state.workspace, prompt, state.sessionId, config.replanningEffort, signal));
          if (!result?.text?.trim() || result.sessionId !== state.sessionId) throw new Error('Codex did not resume the expected planning session or returned no instructions.');
          return { status: 'replanned', instructions: result.text };
        } catch (error) {
          // A cancelled tool call did not produce instructions for the agent.
          // Allow the same blocker to be submitted again without spending a replan.
          if (context.signal?.aborted) {
            state.blockers.pop();
            state.replans--;
          }
          throw error;
        }
      });
    },
    async finish(_args, context) {
      const key = await keyOf(context);
      if (active.has(key)) throw new Error('Cannot finish while a Codex call is running.');
      if (!states.delete(key)) throw new Error('No active dsh-codex task.');
      return { status: 'finished' };
    },
    dispose() { disposed = true; for (const controller of active.values()) controller.abort(); states.clear(); },
  };
}
