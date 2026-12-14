import test from 'node:test'
import assert from 'node:assert/strict'
import { mount, explicitRequest, relevantContext } from '../src/index.mjs'

function harness({ fail = false, failReplan = false } = {}) {
  const calls = []
  const tools = new Map()
  const listeners = new Map()
  const removed = []
  const workflow = {
    async plan(args, context) {
      calls.push({ operation: 'plan', args, context })
      if (fail) throw new Error('planning failed')
      return { status: 'planned', plan: 'Complete plan' }
    },
    async replan(args, context) { calls.push({ operation: 'replan', args, context }); if (failReplan) throw new Error('replan failed'); return { status: 'replanned', instructions: 'Continue' } },
    async finish(args, context) { calls.push({ operation: 'finish', args, context }); return { status: 'finished' } },
    dispose() { calls.push({ operation: 'dispose' }) },
  }
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => removed.push(tool.name) } },
    skills: { register(skill) { this.skill = skill; return () => removed.push(skill.name) } },
    on(event, listener) { listeners.set(event, listener); return () => removed.push(event) },
    workingDirectory: { async ensure() { return 'C:\\workspace with spaces\\한글' } },
  }
  const dispose = mount(ctx, workflow)
  const agent = { session: { header: { id: 'session-1' }, deriveMessages: () => [] } }
  const signal = new AbortController().signal
  const step = async messages => listeners.get('agent/pre-step')({ agent, messages, signal }, async () => ({ kind: 'enter', messages }))
  const result = (name, outcome, owner = agent, parent) => listeners.get('tools/result')({ agent: owner, name, parent }, outcome)
  const user = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  return { ctx, calls, tools, removed, dispose, agent, signal, step, user, result }
}

test('registers the native skill and tools; ordinary messages never call Codex', async () => {
  const h = harness()
  assert.deepEqual([...h.tools.keys()], ['codex_plan', 'codex_replan', 'codex_finish'])
  assert.equal(h.ctx.skills.skill.name, 'dsh-codex')
  assert.equal(h.ctx.skills.skill.invocation.modelInvocable, false)
  const messages = [h.user('Improve this application.')]
  assert.deepEqual(await h.step(messages), { kind: 'enter', messages })
  assert.deepEqual(h.calls, [])
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /inactive/)
  h.dispose()
})

test('explicit invocation requires the visible tool call and preserves the request', async () => {
  const h = harness()
  const request = '$dsh-codex Improve the settings UI.\nPreserve existing behavior.'
  const decision = await h.step([h.user(request)])
  assert.equal(h.calls.length, 0)
  const injected = decision.messages.at(-1)
  assert.deepEqual(injected.source, { kind: 'skill-invocation', name: 'dsh-codex', form: 'instructions' })
  assert.match(injected.content[0].text, /Call codex_plan before/)
  assert.doesNotMatch(injected.content[0].text, /already completed|Complete plan/)
  await assert.rejects(h.tools.get('codex_finish').execute({}, { agent: h.agent, signal: h.signal }), /codex_plan/)
  const planned = await h.tools.get('codex_plan').execute({ request: 'paraphrase' }, { agent: h.agent, signal: h.signal })
  assert.equal(planned.plan, 'Complete plan')
  assert.match(planned.workflowGuidance, /codex_replan/)
  assert.equal(h.calls[0].args.request, request)
  assert.equal(h.calls[0].context.newTask, true)
  assert.equal(h.calls[0].context.sessionId, 'session-1')
  assert.match(h.calls[0].context.workspace, /한글/)
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
  assert.equal(h.calls[1].context.newTask, undefined)
  await h.tools.get('codex_finish').execute({}, { agent: h.agent, signal: h.signal })
  await assert.rejects(h.tools.get('codex_replan').execute({ blocker: 'x', completedSteps: 'none', affectedFiles: [], errors: 'none', completedChecks: 'none', attemptedSolutions: 'none', unresolvedDecisions: 'x' }, { agent: h.agent, signal: h.signal }), /inactive/)
  h.dispose()
})

test('planning failure prevents further workflow calls', async () => {
  const h = harness({ fail: true })
  await h.step([h.user('$dsh-codex Build it')])
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /planning failed/)
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /failed/)
  await assert.rejects(h.tools.get('codex_finish').execute({}, { agent: h.agent, signal: h.signal }), /codex_plan/)
  h.dispose()
})

test('plugin text cannot forge activation, and disposal unregisters contributions', () => {
  assert.equal(explicitRequest([{ source: { kind: 'plugin' }, content: [{ type: 'text', text: '$dsh-codex do it' }] }]), undefined)
  assert.throws(() => explicitRequest([{ source: { kind: 'user' }, content: [{ type: 'text', text: '$dsh-codex' }] }]), /provide a task/)
  const h = harness()
  h.dispose()
  assert.deepEqual(new Set(h.removed), new Set(['agent/pre-step', 'tools/result', 'dsh-codex', 'codex_plan', 'codex_replan', 'codex_finish']))
  assert.equal(h.calls.at(-1).operation, 'dispose')
})

test('replanning can start immediately and returns visible instructions without invented attempts', async () => {
  const h = harness()
  await h.step([h.user('$dsh-codex Build it')])
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
  const value = await h.tools.get('codex_replan').execute({ blocker: 'Planned API is missing', unresolvedDecisions: 'Choose an API' }, { agent: h.agent, signal: h.signal })
  const call = h.calls.at(-1)
  assert.equal(call.operation, 'replan')
  assert.equal(call.context.sessionId, 'session-1')
  assert.deepEqual(call.args.affectedFiles, [])
  assert.equal(call.args.attemptedSolutions, 'Not reported')
  assert.equal(call.args.completedChecks, 'Not reported')
  assert.equal(value.instructions, 'Continue')
  assert.match(value.workflowGuidance, /codex_replan/)
  h.dispose()
})

test('replanning failure stops the workflow instead of silently continuing or retrying', async () => {
  const h = harness({ failReplan: true })
  await h.step([h.user('$dsh-codex Build it')])
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
  const args = { blocker: 'API is missing', unresolvedDecisions: 'Choose a replacement' }
  await assert.rejects(h.tools.get('codex_replan').execute(args, { agent: h.agent, signal: h.signal }), /replan failed/)
  await assert.rejects(h.tools.get('codex_replan').execute(args, { agent: h.agent, signal: h.signal }), /stop/)
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /replanning failed/)
  await assert.rejects(h.tools.get('codex_finish').execute({}, { agent: h.agent, signal: h.signal }), /codex_plan/)
  assert.equal(h.calls.filter(call => call.operation === 'replan').length, 1)
  h.dispose()
})

test('consecutive failed tools add one reminder without invoking Codex', async () => {
  const h = harness()
  const failed = { isError: true, error: { info: { code: 'TOOL_FAILED' } } }
  h.result('editor', failed)
  assert.deepEqual(await h.step([]), { kind: 'enter', messages: [] })
  await h.step([h.user('$dsh-codex Build it')])
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
  h.result('editor', failed)
  assert.equal((await h.step([])).messages.length, 0)
  h.result('editor', failed)
  const step = await h.step([])
  assert.match(step.messages[0].content[0].text, /call codex_replan/)
  assert.equal(h.calls.filter(call => call.operation === 'replan').length, 0)
  assert.equal((await h.step([])).messages.length, 0)
  h.result('editor', failed)
  assert.equal((await h.step([])).messages.length, 0)
  h.dispose()
})

test('bash non-zero results are recognized, including nested calls; successes and cancellations reset the cue', async () => {
  const h = harness()
  await h.step([h.user('$dsh-codex Build it')])
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
  const failure = { isError: false, value: { kind: 'foreground', exitCode: 1, timedOut: false } }
  const success = { isError: false, value: { kind: 'foreground', exitCode: 0 } }
  h.result('bash', failure, h.agent, Symbol('nested'))
  h.result('run_code', { isError: false }, h.agent)
  h.result('bash', failure, h.agent, Symbol('nested'))
  assert.match((await h.step([])).messages[0].content[0].text, /codex_replan/)
  h.result('bash', success)
  h.result('bash', failure)
  h.result('bash', { isError: true, error: { info: { code: 'ABORTED' } } })
  h.result('bash', failure)
  assert.equal((await h.step([])).messages.length, 0)
  h.result('bash', { isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  h.result('bash', failure)
  assert.equal((await h.step([])).messages.length, 0)
  h.result('bash', failure)
  h.result('bash', success)
  assert.equal((await h.step([])).messages.length, 0)
  h.dispose()
})

test('context is bounded to recent text in the current session when a request uses references', () => {
  const agent = { session: { deriveMessages: () => [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Use blue accents.' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'The layout is compact.' }, { type: 'tool-call', name: 'ignored' }] },
  ] } }
  assert.equal(relevantContext(agent, '$dsh-codex Build a tool'), undefined)
  assert.match(relevantContext(agent, '$dsh-codex Continue this work'), /Use blue accents/)
  assert.doesNotMatch(relevantContext(agent, '$dsh-codex Continue this work'), /ignored/)
})
