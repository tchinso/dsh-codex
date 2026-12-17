import test from 'node:test'
import assert from 'node:assert/strict'
import { mount, explicitRequest, relevantContext, Config } from '../src/index.mjs'

test('accepts Codex reasoning effort settings for both planning stages', () => {
  assert.equal(Config({}).timeoutSeconds, 1500)
  assert.equal(Config({}).maxReplans, 15)
  for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
    const config = Config({ planningEffort: effort, replanningEffort: effort })
    assert.equal(config.planningEffort, effort)
    assert.equal(config.replanningEffort, effort)
  }
  assert.throws(() => Config({ planningEffort: 'invalid' }))
})

function harness({ fail = false, failReplan = false, interruptPlan = false, interruptReplan = false } = {}) {
  const calls = []
  const tools = new Map()
  const listeners = new Map()
  const removed = []
  const workflow = {
    async test(args, context) { calls.push({ operation: 'test', args, context }); return { connection: 'ok' } },
    async plan(args, context) {
      calls.push({ operation: 'plan', args, context })
      if (interruptPlan) {
        interruptPlan = false
        await new Promise((resolve, reject) => context.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
      }
      if (fail) throw new Error(typeof fail === 'string' ? fail : 'planning failed')
      return { status: 'planned', plan: 'Complete plan' }
    },
    async replan(args, context) {
      calls.push({ operation: 'replan', args, context })
      if (interruptReplan) {
        interruptReplan = false
        await new Promise((resolve, reject) => context.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
      }
      if (failReplan) throw new Error('replan failed')
      return { status: 'replanned', instructions: 'Continue' }
    },
    async finish(args, context) { calls.push({ operation: 'finish', args, context }); return { status: 'finished' } },
    dispose() { calls.push({ operation: 'dispose' }) },
  }
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => removed.push(tool.name) } },
    skills: { all: new Map(), register(skill) { this.all.set(skill.name, skill); if (skill.name === 'dsh-codex') this.skill = skill; return () => removed.push(skill.name) } },
    on(event, listener) { listeners.set(event, listener); return () => removed.push(event) },
    workingDirectory: { async ensure() { return 'C:\\workspace with spaces\\한글' } },
  }
  const dispose = mount(ctx, workflow)
  // Exercise the full start/poll sequence for the existing workflow assertions.
  // The separate asynchronous integration tests inspect each individual call.
  for (const name of ['codex_plan', 'codex_replan']) {
    const start = tools.get(name)
    tools.set(name, { ...start, async execute(args, exec) {
      const initial = await start.execute(args, exec)
      if (initial.status !== 'pending') return initial
      while (true) {
        if (exec.signal?.aborted) {
          await tools.get('codex_cancel').execute({}, { ...exec, signal: new AbortController().signal })
          throw new Error('cancelled')
        }
        await new Promise(resolve => setImmediate(resolve))
        let result
        try { result = await tools.get('codex_wait').execute({}, exec) } catch (error) {
          if (!exec.signal?.aborted) throw error
          await tools.get('codex_cancel').execute({}, { ...exec, signal: new AbortController().signal })
          throw new Error('cancelled')
        }
        if (result.status !== 'pending') return result
      }
    } })
  }
  const agent = { session: { header: { id: 'session-1' }, deriveMessages: () => [] } }
  const signal = new AbortController().signal
  const step = async (messages, next = async () => ({ kind: 'enter', messages })) => listeners.get('agent/pre-step')({ agent, messages, signal }, next)
  const result = (name, outcome, owner = agent, parent) => listeners.get('tools/result')({ agent: owner, name, parent }, outcome)
  const user = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  return { ctx, calls, tools, removed, dispose, agent, signal, step, user, result }
}

test('registers the native skill and tools; ordinary messages never call Codex', async () => {
  const h = harness()
  assert.deepEqual([...h.tools.keys()], ['codex_test', 'codex_plan', 'codex_replan', 'codex_wait', 'codex_cancel', 'codex_finish'])
  assert.equal(h.ctx.skills.skill.name, 'dsh-codex')
  assert.equal(h.ctx.skills.skill.invocation.modelInvocable, false)
  const messages = [h.user('Improve this application.')]
  assert.deepEqual(await h.step(messages), { kind: 'enter', messages })
  assert.deepEqual(h.calls, [])
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /inactive/)
  h.dispose()
})

for (const gesture of ['$dsh-codex', '/dsh-codex']) test(`${gesture} requires the visible tool call and preserves the request`, async () => {
  const h = harness()
  const request = `${gesture} Improve the settings UI.\nPreserve existing behavior.`
  // The DSH skill listener injects slash skills itself, before or after this
  // plugin's listener depending on registration order.
  const decision = await h.step([h.user(request)])
  assert.equal(h.calls.length, 0)
  if (gesture.startsWith('$')) {
    const injected = decision.messages.at(-1)
    assert.deepEqual(injected.source, { kind: 'skill-invocation', name: 'dsh-codex', form: 'instructions' })
    assert.match(injected.content[0].text, /Call codex_plan before/)
    assert.doesNotMatch(injected.content[0].text, /already completed|Complete plan/)
  } else {
    assert.equal(decision.messages.length, 1)
    assert.match(h.ctx.skills.skill.content, /Call codex_plan before/)
  }
  await assert.rejects(h.tools.get('codex_finish').execute({}, { agent: h.agent, signal: h.signal }), /codex_plan/)
  const planned = await h.tools.get('codex_plan').execute({ request: 'paraphrase' }, { agent: h.agent, signal: h.signal })
  assert.equal(planned.plan, 'Complete plan')
  assert.match(planned.workflowGuidance, /Codex owns technical decisions/)
  assert.match(h.ctx.skills.skill.content, /Codex owns the technical judgment and direction/)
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

test('slash activation follows DSH token boundaries and user text blocks', async () => {
  const h = harness()
  const request = 'Please use /dsh-codex\nBuild it.'
  await h.step([h.user(request)])
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
  await h.tools.get('codex_replan').execute({ blocker: 'API missing', unresolvedDecisions: 'Select an API' }, { agent: h.agent, signal: h.signal })
  assert.equal(h.calls[0].args.request, request)
  assert.equal(h.calls[1].operation, 'replan')
  assert.equal(explicitRequest([h.user('/dsh-codex/file')]), undefined)
  assert.equal(explicitRequest([h.user('/dsh-codex-extra task')]), undefined)
  assert.equal(explicitRequest([h.user('prefix/dsh-codex task')]), undefined)
  assert.throws(() => explicitRequest([h.user('/dsh-codex')]), /provide a task/)
  assert.throws(() => explicitRequest([{ source: { kind: 'user' }, content: [{ type: 'text', text: '/dsh-codex task' }, { type: 'image' }] }]), /non-text/)
  assert.equal(explicitRequest([{ source: { kind: 'plugin' }, content: [{ type: 'text', text: '/dsh-codex task' }] }]), undefined)
  assert.equal(explicitRequest([{ source: { kind: 'user' }, content: [{ type: 'text', text: 'Task' }, { type: 'text', text: '/dsh-codex' }] }]), 'Task\n/dsh-codex')
  h.dispose()
})

test('native slash injection and activation compose in either listener order', async () => {
  for (const hostFirst of [true, false]) {
    const h = harness()
    const messages = [h.user('/dsh-codex Build it')]
    const nativeInjection = { source: { kind: 'skill-invocation', name: 'dsh-codex', form: 'instructions' }, content: [{ type: 'text', text: h.ctx.skills.skill.content }] }
    const host = async next => {
      const decision = await next()
      return { ...decision, messages: [...decision.messages, nativeInjection] }
    }
    const decision = hostFirst
      ? await host(() => h.step(messages))
      : await h.step(messages, () => host(async () => ({ kind: 'enter', messages })))
    assert.equal(decision.messages.filter(message => message.source?.kind === 'skill-invocation').length, 1)
    await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
    await h.tools.get('codex_replan').execute({ blocker: 'API missing', unresolvedDecisions: 'Select an API' }, { agent: h.agent, signal: h.signal })
    assert.deepEqual(h.calls.map(call => call.operation), ['plan', 'replan'])
    h.dispose()
  }
})

test('planning failure prevents further workflow calls', async () => {
  const h = harness({ fail: true })
  await h.step([h.user('$dsh-codex Build it')])
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /planning failed/)
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /failed/)
  await assert.rejects(h.tools.get('codex_finish').execute({}, { agent: h.agent, signal: h.signal }), /codex_plan/)
  h.dispose()
})

test('an interrupted planning call can be retried with the original request', async () => {
  const h = harness({ interruptPlan: true })
  await h.step([h.user('/dsh-codex Build it')])
  const controller = new AbortController()
  const pending = h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, /cancelled/)
  const result = await h.tools.get('codex_plan').execute({ request: 'ignored' }, { agent: h.agent, signal: h.signal })
  assert.equal(result.plan, 'Complete plan')
  assert.equal(h.calls[1].args.request, '/dsh-codex Build it')
  assert.equal(h.calls[1].context.newTask, true)
  h.dispose()
})

test('an interrupted replanning call can be retried', async () => {
  const h = harness({ interruptReplan: true })
  await h.step([h.user('/dsh-codex Build it')])
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
  const controller = new AbortController()
  const args = { blocker: 'API missing', unresolvedDecisions: 'Choose an API' }
  const pending = h.tools.get('codex_replan').execute(args, { agent: h.agent, signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, /cancelled/)
  assert.equal((await h.tools.get('codex_replan').execute(args, { agent: h.agent, signal: h.signal })).instructions, 'Continue')
  h.dispose()
})

test('a lost planning failure remains visible on subsequent calls without running another plan', async () => {
  const h = harness({ fail: 'Codex authentication failed' })
  await h.step([h.user('$dsh-codex Build it')])
  // A surrounding concurrent tool call can fail first and hide this result.
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }).catch(() => {})
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /Codex authentication failed/)
  assert.equal(h.calls.filter(call => call.operation === 'plan').length, 1)
  h.dispose()
})

test('a lost replanning failure remains visible on subsequent calls without running another replan', async () => {
  const h = harness({ failReplan: true })
  await h.step([h.user('$dsh-codex Build it')])
  await h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal })
  const args = { blocker: 'API is missing', unresolvedDecisions: 'Choose a replacement' }
  await h.tools.get('codex_replan').execute(args, { agent: h.agent, signal: h.signal }).catch(() => {})
  await assert.rejects(h.tools.get('codex_replan').execute(args, { agent: h.agent, signal: h.signal }), /replan failed/)
  assert.equal(h.calls.filter(call => call.operation === 'replan').length, 1)
  h.dispose()
})

test('plugin text cannot forge activation, and disposal unregisters contributions', () => {
  assert.equal(explicitRequest([{ source: { kind: 'plugin' }, content: [{ type: 'text', text: '$dsh-codex do it' }] }]), undefined)
  assert.throws(() => explicitRequest([{ source: { kind: 'user' }, content: [{ type: 'text', text: '$dsh-codex' }] }]), /provide a task/)
  const h = harness()
  h.dispose()
  assert.deepEqual(new Set(h.removed), new Set(['agent/pre-step', 'tools/result', 'dsh-codex', 'dsh-codex-test', 'codex_test', 'codex_plan', 'codex_replan', 'codex_wait', 'codex_cancel', 'codex_finish']))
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
  assert.match(step.messages[0].content[0].text, /call codex_replan/i)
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

test('removed dsh-codexx invocations do not activate the workflow', () => {
  const user = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  for (const gesture of ['/dsh-codexx', '$dsh-codexx', '/dsh-codexx/file']) {
    assert.equal(explicitRequest([user(gesture + ' task')]), undefined)
  }
})

test('diagnostic requires an explicit user slash invocation and does not activate planning', async () => {
  const h = harness()
  await assert.rejects(h.tools.get('codex_test').execute({}, { agent: h.agent, signal: h.signal }), /Invoke/)
  await h.step([h.user('/dsh-codex-test')])
  assert.equal((await h.tools.get('codex_test').execute({}, { agent: h.agent, signal: h.signal })).connection, 'ok')
  await assert.rejects(h.tools.get('codex_test').execute({}, { agent: h.agent, signal: h.signal }), /Invoke/)
  await assert.rejects(h.tools.get('codex_plan').execute({}, { agent: h.agent, signal: h.signal }), /inactive/)
  h.dispose()
})
