import test from 'node:test'
import assert from 'node:assert/strict'
import { mount } from '../src/index.mjs'

function harness() {
  const tools = new Map()
  const listeners = new Map()
  const operations = []
  const workflow = {
    plan(args, context) { return operation('plan', args, context) },
    replan(args, context) { return operation('replan', args, context) },
    async finish() { return { status: 'finished' } },
    dispose() {},
  }
  function operation(kind, args, context) {
    return new Promise((resolve, reject) => {
      const op = { kind, args, context, resolve, reject }
      operations.push(op)
      if (context.signal.aborted) reject(new Error('cancelled'))
      else context.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    })
  }
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => {} } },
    skills: { register() { return () => {} } },
    on(name, fn) { listeners.set(name, fn); return () => {} },
    workingDirectory: { async ensure() { return 'workspace' } },
  }
  const dispose = mount(ctx, workflow)
  const agent = id => ({ session: { header: { id }, deriveMessages: () => [] } })
  const signal = new AbortController().signal
  const activate = (who, task = 'Build it') => {
    const messages = [{ source: { kind: 'user' }, content: [{ type: 'text', text: `/dsh-codex ${task}` }] }]
    return listeners.get('agent/pre-step')({ agent: who, messages, signal }, async () => ({ kind: 'enter', messages }))
  }
  const call = (name, who, args = {}, callSignal = signal) => tools.get(name).execute(args, { agent: who, signal: callSignal })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  return { agent, activate, call, operations, dispose, tick }
}

test('planning and replanning outlive short calls and are collected through polling', async t => {
  const h = harness(), a = h.agent('a')
  await h.activate(a)
  const controller = new AbortController()
  assert.equal((await h.call('codex_plan', a, {}, controller.signal)).status, 'pending')
  await h.tick()
  assert.equal(h.operations.length, 1)
  controller.abort()
  assert.equal(h.operations[0].context.signal.aborted, false)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const firstWait = h.call('codex_wait', a)
  t.mock.timers.tick(30000)
  assert.equal((await firstWait).status, 'pending')
  t.mock.timers.reset()
  const waiter = new AbortController()
  const interruptedWait = h.call('codex_wait', a, {}, waiter.signal)
  waiter.abort()
  await assert.rejects(interruptedWait)
  assert.equal(h.operations[0].context.signal.aborted, false)
  h.operations[0].resolve({ status: 'planned', plan: 'plan' })
  await h.tick()
  assert.equal((await h.call('codex_wait', a)).plan, 'plan')
  assert.equal((await h.call('codex_replan', a, { blocker: 'checkpoint', unresolvedDecisions: 'next step' })).status, 'pending')
  await h.tick()
  assert.equal(h.operations.length, 2)
  const replanWait = new AbortController()
  const interruptedReplanWait = h.call('codex_wait', a, {}, replanWait.signal)
  replanWait.abort()
  await assert.rejects(interruptedReplanWait)
  assert.equal(h.operations[1].context.signal.aborted, false)
  h.operations[1].resolve({ status: 'replanned', instructions: 'continue' })
  await h.tick()
  assert.equal((await h.call('codex_wait', a)).instructions, 'continue')
  h.dispose()
})

test('background errors remain visible and do not restart planning', async () => {
  const h = harness(), a = h.agent('a')
  await h.activate(a)
  await h.call('codex_plan', a)
  await h.tick()
  h.operations[0].reject(new Error('authentication failed'))
  await h.tick()
  await assert.rejects(h.call('codex_wait', a), /authentication failed/)
  await assert.rejects(h.call('codex_wait', a), /authentication failed/)
  assert.equal(h.operations.length, 1)
  h.dispose()
})

test('explicit cancellation, new task and disposal abort background operations', async () => {
  const h = harness(), a = h.agent('a')
  await h.activate(a)
  await h.call('codex_plan', a)
  await h.tick()
  assert.equal((await h.call('codex_cancel', a)).status, 'cancelled')
  assert.equal(h.operations[0].context.signal.aborted, true)
  await h.tick()
  await h.call('codex_plan', a)
  await h.tick()
  await h.activate(a, 'New task')
  assert.equal(h.operations[1].context.signal.aborted, true)
  await h.call('codex_plan', a)
  await h.tick()
  h.dispose()
  assert.equal(h.operations[2].context.signal.aborted, true)
})

test('background operations and results are isolated by agent', async t => {
  const h = harness(), a = h.agent('a'), b = h.agent('b')
  await h.activate(a, 'Task A')
  await h.activate(b, 'Task B')
  await h.call('codex_plan', a)
  await h.call('codex_plan', b)
  await h.tick()
  h.operations[0].resolve({ status: 'planned', plan: 'A' })
  await h.tick()
  assert.equal((await h.call('codex_wait', a)).plan, 'A')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const waitB = h.call('codex_wait', b)
  t.mock.timers.tick(30000)
  assert.equal((await waitB).status, 'pending')
  t.mock.timers.reset()
  await h.call('codex_cancel', b)
  assert.equal(h.operations[1].context.signal.aborted, true)
  h.dispose()
})
