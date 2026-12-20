import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { createWorkflow } from './workflow.mjs'
import { reasoningEfforts } from './codex-client.mjs'

export const name = 'dsh-codex'
export const inject = ['tools', 'skills', 'agents', 'workingDirectory']

export const Config = z.object({
  model: z.string().description('Codex model; empty uses the Codex default.'),
  planningEffort: z.union(reasoningEfforts).default('high').description('Planning reasoning effort.'),
  replanningEffort: z.union(reasoningEfforts).default('high').description('Replanning reasoning effort.'),
  maxReplans: z.number().default(15).description('Maximum replans per task.'),
  timeoutSeconds: z.number().default(1500).description('Codex call timeout in seconds.'),
  resume: z.boolean().default(true).description('Resume the task planning session.'),
  planPromptPath: z.string().description('Optional planning prompt override path.'),
  replanPromptPath: z.string().description('Optional replanning prompt override path.'),
})

const skillPath = new URL('../skills/dsh-codex/SKILL.md', import.meta.url)
const skillContent = readFileSync(skillPath, 'utf8')
const testSkillPath = new URL('../skills/dsh-codex-test/SKILL.md', import.meta.url)
const testSkillContent = readFileSync(testSkillPath, 'utf8')
const replanGuidance = 'Implement Codex instructions with DSH tools. Codex owns technical decisions: before any implementation choice, fix, tradeoff, or verification strategy not explicitly settled by Codex, stop and call codex_replan with the decision and evidence. Also call at planned checkpoints when substantial work remains. Execute unambiguous mechanical details; preserve completed work and valid checks. If replanning fails, stop and report the failure.'
const waitGuidance = 'This Codex operation is still running. Repeated codex_wait calls are expected while it is pending, even if DSH warns about a repeated run_code call. Wait for this operation again; do not start another plan or replan. If a wait returns a completed result, follow that result; if it fails, stop and report the error.'
const completedWaitGuidance = 'If a DSH repeated-tool notice refers to the codex_wait that returned this result, follow the completed result instead of waiting again.'
const failureMessage = error => error instanceof Error && error.message ? error.message : 'Unknown error.'
const textOutput = {
  schema: { type: 'object', additionalProperties: true, properties: {} },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

// Match DSH's whitespace-bounded slash gesture in any text block. The legacy
// dollar gesture remains limited to the beginning of the first text block.
const slashGesture = /(^|\s)\/dsh-codex(?=\s|$)/
const dollarGesture = /^\s*\$dsh-codex(?=\s|$)/

// Only a user-authored message containing an explicit gesture authorizes a task.
export function explicitRequest(messages) {
  const matched = []
  for (const message of messages) {
    if (message.source?.kind !== 'user') continue
    const blocks = message.content?.filter(block => block.type === 'text') ?? []
    const hasSlash = blocks.some(block => slashGesture.test(block.text))
    const hasDollar = blocks.length > 0 && dollarGesture.test(blocks[0].text)
    if (!hasSlash && !hasDollar) continue
    if (message.content.some(block => block.type !== 'text')) {
      throw new Error('dsh-codex: include the task as text; non-text attachments cannot be forwarded to the planner.')
    }
    const request = blocks.map(block => block.text).join('\n')
    if (!request.replace(dollarGesture, '').replace(/(^|\s)\/dsh-codex(?=\s|$)/g, '$1').trim()) {
      throw new Error('dsh-codex: provide a task with /dsh-codex or $dsh-codex.')
    }
    matched.push(request)
  }
  if (matched.length > 1) throw new Error('dsh-codex: submit one explicitly invoked task at a time.')
  return matched[0]
}

// For reference-dependent requests, include only recent conversational text from
// this agent's current session. Never read other sessions or tool transcripts.
export function relevantContext(agent, request) {
  if (!/\b(?:this|that|these|those|it|above|earlier|previous|continue|same|again)\b/i.test(request)) return undefined
  if (typeof agent.session?.deriveMessages !== 'function') return undefined
  const messages = agent.session.deriveMessages().filter(message =>
    (message.role === 'user' && message.source?.kind === 'user') || message.role === 'assistant')
  const excerpts = messages.slice(-4).map(message => ({
    role: message.role,
    text: (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'),
  })).filter(message => message.text && message.text !== request)
  if (!excerpts.length) return undefined
  const text = excerpts.map(message => `${message.role}: ${message.text}`).join('\n\n')
  return text.length <= 8000 ? text : `[Earlier text omitted; recent excerpt follows]\n${text.slice(-8000)}`
}

export function apply(ctx, config = {}) {
  return mount(ctx, createWorkflow(config))
}

// Separate mounting from workflow construction so lifecycle behavior can be
// tested without starting Codex.
export function mount(ctx, workflow) {
  const active = new WeakMap()
  const testRequests = new WeakSet()
  const lifecycle = new AbortController()
  const disposers = []
  const runContext = async (agent, signal, newTask = false) => {
    if (!agent?.session?.header?.id) throw new Error('dsh-codex requires an active DSH session.')
    const callSignal = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal
    return {
      sessionId: String(agent.session.header.id),
      workspace: await ctx.workingDirectory.ensure(agent, callSignal),
      signal: callSignal,
      ...(newTask ? { newTask: true } : {}),
    }
  }
  const authorized = exec => {
    const state = exec.agent && active.get(exec.agent)
    if (!state) throw new Error('dsh-codex is inactive. Start a task with /dsh-codex or $dsh-codex.')
    return state
  }

  // A Codex operation belongs to the task, not an individual run_code call.
  const startOperation = (state, kind, action) => {
    const controller = new AbortController()
    const operation = { kind, controller, status: 'pending' }
    state.operation = operation
    operation.promise = (async () => {
      try {
        if (state.predecessor) await state.predecessor
        controller.signal.throwIfAborted()
        const result = await action(AbortSignal.any([controller.signal, lifecycle.signal]))
        operation.status = 'completed'
        operation.result = { ...result, workflowGuidance: `${replanGuidance} ${completedWaitGuidance}` }
        state.status = 'planned'
      } catch (error) {
        if (controller.signal.aborted || lifecycle.signal.aborted) {
          operation.status = 'cancelled'
          state.status = kind === 'plan' ? 'pending' : 'planned'
        } else {
          operation.status = 'failed'
          operation.error = failureMessage(error)
          state.failure = operation.error
          state.status = kind === 'plan' ? 'failed' : 'replan_failed'
        }
      }
    })()
    return { status: 'pending', waitGuidance }
  }
  const waitForOperation = async (operation, signal) => {
    if (signal?.aborted) signal.throwIfAborted()
    if (operation.status === 'pending') {
      let timer, abort
      try {
        await Promise.race([
          operation.promise,
          new Promise(resolve => { timer = setTimeout(resolve, 30000) }),
          ...(signal ? [new Promise((_, reject) => {
            abort = () => reject(signal.reason ?? new Error('Wait cancelled.'))
            signal.addEventListener('abort', abort, { once: true })
          })] : []),
        ])
      } finally {
        clearTimeout(timer)
        if (abort) signal.removeEventListener('abort', abort)
      }
    }
    if (operation.status === 'pending') return { status: 'pending', waitGuidance }
    if (operation.status === 'failed') throw new Error('Codex ' + operation.kind + ' failed: ' + operation.error + '. Report the failure and stop this task.')
    if (operation.status === 'cancelled') return { status: 'cancelled' }
    return operation.result
  }

  disposers.push(ctx.skills.register({
    name: 'dsh-codex',
    description: 'Use only when the user explicitly invokes /dsh-codex or $dsh-codex.',
    source: 'runtime',
    invocation: { modelInvocable: false, userInvocable: true },
    resourceBase: { kind: 'directory', path: fileURLToPath(new URL('../skills/dsh-codex/', import.meta.url)) },
    content: skillContent,
  }))

  disposers.push(ctx.skills.register({
    name: 'dsh-codex-test',
    description: 'Check the Codex bridge when explicitly requested by the user.',
    source: 'runtime',
    invocation: { modelInvocable: false, userInvocable: true },
    resourceBase: { kind: 'directory', path: fileURLToPath(new URL('../skills/dsh-codex-test/', import.meta.url)) },
    content: testSkillContent,
  }))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_test',
    description: 'Run the explicitly requested Codex bridge diagnostic.',
    parameters: {},
    output: textOutput,
    async execute(_args, exec) {
      if (!exec.agent || !testRequests.has(exec.agent)) throw new Error('Invoke /dsh-codex-test to run the diagnostic.')
      testRequests.delete(exec.agent)
      return workflow.test({}, await runContext(exec.agent, exec.signal))
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_plan',
    description: 'Start the initial Codex plan. Returns pending; call codex_wait until completion.',
    parameters: {
      request: { type: 'string', description: 'Original user request.' },
      context: { type: 'string', description: 'Relevant earlier decisions.' },
      constraints: { type: 'string', description: 'Additional task constraints.' },
    },
    output: textOutput,
    async execute(args, exec) {
      exec.signal?.throwIfAborted()
      const state = authorized(exec)
      if (state.status === 'planning') throw new Error('Codex planning is already running; call codex_wait for its result.')
      if (state.status === 'failed') throw new Error(`Codex planning failed: ${state.failure}. Report the failure and stop this task.`)
      if (state.status === 'replanning') throw new Error('Codex replanning is already running; call codex_wait for its result.')
      if (state.status === 'replan_failed') throw new Error(`Codex replanning failed: ${state.failure}. Report the failure and stop this task.`)
      if (state.status === 'planned') return workflow.plan({ ...args, request: state.request, context: state.context || args.context }, await runContext(exec.agent, exec.signal)).then(result => ({ ...result, workflowGuidance: replanGuidance }))
      state.status = 'planning'
      return startOperation(state, 'plan', async signal =>
        workflow.plan({ ...args, request: state.request, context: state.context || args.context }, await runContext(exec.agent, signal, true)))
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_replan',
    description: 'Start Codex replanning at a checkpoint or unresolved decision. Returns pending; call codex_wait until completion.',
    parameters: {
      blocker: { type: 'string', description: 'What changed or blocked the current plan.', required: true },
      completedSteps: { type: 'string', description: 'Completed work, or none yet.' },
      affectedFiles: { type: 'array', items: { type: 'string' }, description: 'Affected paths; use an empty list if unknown.' },
      errors: { type: 'string', description: 'Relevant errors, or none.' },
      completedChecks: { type: 'string', description: 'Checks and results, or none yet.' },
      attemptedSolutions: { type: 'string', description: 'Attempts made, or none yet.' },
      unresolvedDecisions: { type: 'string', description: 'The consequential decision that needs resolution.', required: true },
    },
    output: textOutput,
    async execute(args, exec) {
      const state = authorized(exec)
      if (state.status === 'replan_failed') throw new Error(`Codex replanning failed: ${state.failure}. Report the failure and stop this task.`)
      if (state.status === 'replanning' || state.status === 'planning') throw new Error('A Codex operation is already running; call codex_wait for its result.')
      if (state.status !== 'planned') throw new Error('Call codex_plan successfully before replanning; stop if replanning has failed.')
      state.status = 'replanning'
      state.toolFailures = undefined
      state.failureReminder = false
      const report = { ...args, completedSteps: args.completedSteps || 'Not reported', affectedFiles: args.affectedFiles || [], errors: args.errors || 'Not reported', completedChecks: args.completedChecks || 'Not reported', attemptedSolutions: args.attemptedSolutions || 'Not reported' }
      return startOperation(state, 'replan', async signal => workflow.replan(report, await runContext(exec.agent, signal)))
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_wait',
    description: 'Wait up to 30 seconds for the current Codex plan or replan. Repeat while pending.',
    parameters: {},
    output: textOutput,
    async execute(_args, exec) {
      const operation = authorized(exec).operation
      if (!operation) throw new Error('No Codex plan or replan has been started.')
      return waitForOperation(operation, exec.signal)
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_cancel',
    description: 'Cancel the current Codex plan or replan.',
    parameters: {},
    output: textOutput,
    async execute(_args, exec) {
      const operation = authorized(exec).operation
      if (!operation || operation.status !== 'pending') throw new Error('No Codex operation is running.')
      operation.controller.abort()
      await operation.promise
      return operation.status === 'completed' ? operation.result : { status: 'cancelled' }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_finish',
    description: 'Complete the active Codex workflow after verification.',
    parameters: {},
    output: textOutput,
    async execute(args, exec) {
      if (authorized(exec).status !== 'planned') throw new Error('Call codex_plan successfully before finishing; if replanning failed, stop and report the failure.')
      const result = await workflow.finish(args, await runContext(exec.agent, exec.signal))
      active.delete(exec.agent)
      return result
    },
  })))

  // A repeated error is a cue to reconsider the plan, not an automatic Codex call.
  // tools/result is a scoped, final-outcome event in DSH 0.2.2 and 0.3.0.
  disposers.push(ctx.on('tools/result', (exec, result) => {
    const state = exec.agent && active.get(exec.agent)
    if (!state || state.status !== 'planned' || exec.name === 'run_code' || exec.name.startsWith('codex_')) return
    const code = result.error?.info?.code || ''
    // Bash returns a successful tool result for a non-zero process exit. Inspect
    // only its documented structured foreground result, never command text.
    const bash = !result.isError && exec.name === 'bash' && result.value?.kind === 'foreground' ? result.value : undefined
    const cancelled = /^(ABORTED|ABORTED_BEFORE_DISPATCH|CANCELLED|DENIED|PERMISSION_DENIED|APPROVAL_REJECTED|APPROVAL_CANCELLED|APPROVAL_UNAVAILABLE)$/i.test(code) || bash?.aborted || bash?.stopped || bash?.sandbox?.denied
    const failed = !cancelled && (result.isError || (bash && (bash.timedOut || (typeof bash.exitCode === 'number' && bash.exitCode !== 0))))
    if (!failed) {
      state.toolFailures = undefined
      state.failureReminder = false
      return
    }
    const count = state.toolFailures?.name === exec.name ? state.toolFailures.count + 1 : 1
    state.toolFailures = { name: exec.name, count }
    if (count === 2) state.failureReminder = true
  }))

  disposers.push(ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    if (messages.some(message => message.source?.kind === 'user')) testRequests.delete(agent)
    if (messages.some(message => message.source?.kind === 'user' && message.content?.some(block => block.type === 'text' && /(^|\s)\/dsh-codex-test(?=\s|$)/.test(block.text)))) {
      if (signal?.aborted) signal.throwIfAborted()
      testRequests.add(agent)
    }
    const request = explicitRequest(messages)
    if (request === undefined) {
      const state = active.get(agent)
      if (state?.status !== 'planned' || !state.failureReminder) return decision
      if (signal?.aborted) signal.throwIfAborted()
      state.failureReminder = false
      const reminder = createUserMessage({ source: { kind: 'skill-invocation', name: 'dsh-codex', form: 'instructions' }, content: [{ type: 'text', text: replanGuidance }] })
      return { ...decision, messages: [...decision.messages, reminder] }
    }
    if (signal?.aborted) signal.throwIfAborted()
    const previous = active.get(agent)?.operation
    if (previous?.status === 'pending') previous.controller.abort()
    active.set(agent, { request, context: relevantContext(agent, request), status: 'pending', predecessor: previous?.promise })
    // DSH injects the registered skill for slash gestures itself. Only the
    // legacy dollar gesture needs our own instructions injection.
    if (messages.some(message => message.source?.kind === 'user' && message.content?.some(block => block.type === 'text' && slashGesture.test(block.text)))) return decision
    const injection = createUserMessage({
      source: { kind: 'skill-invocation', name: 'dsh-codex', form: 'instructions' },
      content: [{ type: 'text', text: skillContent }],
    })
    return { ...decision, messages: [...decision.messages, injection] }
  }))

  return () => {
    lifecycle.abort()
    workflow.dispose()
    for (const dispose of disposers.reverse()) dispose()
  }
}
