import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { createWorkflow } from './workflow.mjs'

export const name = 'dsh-codex'
export const inject = ['tools', 'skills', 'agents', 'workingDirectory']

export const Config = z.object({
  model: z.string().description('Codex model; empty uses the Codex default.'),
  planningEffort: z.union(['minimal', 'low', 'medium', 'high', 'xhigh']).default('high').description('Planning reasoning effort.'),
  replanningEffort: z.union(['minimal', 'low', 'medium', 'high', 'xhigh']).default('high').description('Replanning reasoning effort.'),
  maxReplans: z.number().default(5).description('Maximum replans per task.'),
  timeoutSeconds: z.number().default(600).description('Codex call timeout in seconds.'),
  resume: z.boolean().default(true).description('Resume the task planning session.'),
  planPromptPath: z.string().description('Optional planning prompt override path.'),
  replanPromptPath: z.string().description('Optional replanning prompt override path.'),
})

const skillPath = new URL('../skills/dsh-codex/SKILL.md', import.meta.url)
const skillContent = readFileSync(skillPath, 'utf8')
const textOutput = {
  schema: { type: 'object', additionalProperties: true, properties: {} },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

// Only a user-authored message beginning with the exact gesture authorizes a task.
export function explicitRequest(messages) {
  const matched = []
  for (const message of messages) {
    if (message.source?.kind !== 'user') continue
    const blocks = message.content?.filter(block => block.type === 'text') ?? []
    if (blocks.length === 0 || !/^\s*\$dsh-codex(?=\s|$)/.test(blocks[0].text)) continue
    if (message.content.some(block => block.type !== 'text')) {
      throw new Error('dsh-codex: include the task as text; non-text attachments cannot be forwarded to the planner.')
    }
    const request = blocks.map(block => block.text).join('\n')
    if (!request.replace(/^\s*\$dsh-codex(?=\s|$)/, '').trim()) {
      throw new Error('dsh-codex: provide a task after $dsh-codex.')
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
    if (!state) throw new Error('dsh-codex is inactive. Start a task with $dsh-codex.')
    return state
  }

  disposers.push(ctx.skills.register({
    name: 'dsh-codex',
    description: 'Use only when the user explicitly invokes $dsh-codex.',
    source: 'runtime',
    invocation: { modelInvocable: false, userInvocable: true },
    resourceBase: { kind: 'directory', path: fileURLToPath(new URL('../skills/dsh-codex/', import.meta.url)) },
    content: skillContent,
  }))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_plan',
    description: 'Create the initial Codex plan for the active task.',
    parameters: {
      request: { type: 'string', description: 'Original user request.' },
      context: { type: 'string', description: 'Relevant earlier decisions.' },
      constraints: { type: 'string', description: 'Additional task constraints.' },
    },
    output: textOutput,
    async execute(args, exec) {
      const state = authorized(exec)
      if (state.status === 'planning') throw new Error('Codex planning is already running.')
      if (state.status === 'failed') throw new Error('Codex planning failed. Report the failure and stop this task.')
      const newTask = state.status === 'pending'
      if (newTask) state.status = 'planning'
      try {
        const result = await workflow.plan({ ...args, request: state.request, context: state.context || args.context }, await runContext(exec.agent, exec.signal, newTask))
        if (newTask) state.status = 'planned'
        return result
      } catch (error) {
        if (newTask) state.status = 'failed'
        throw error
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_replan',
    description: 'Resolve a consequential blocker in the active task.',
    parameters: {
      blocker: { type: 'string', required: true },
      completedSteps: { type: 'string', required: true },
      affectedFiles: { type: 'array', items: { type: 'string' }, required: true },
      errors: { type: 'string', required: true },
      completedChecks: { type: 'string', required: true },
      attemptedSolutions: { type: 'string', required: true },
      unresolvedDecisions: { type: 'string', required: true },
    },
    output: textOutput,
    async execute(args, exec) {
      if (authorized(exec).status !== 'planned') throw new Error('Call codex_plan successfully before replanning.')
      return workflow.replan(args, await runContext(exec.agent, exec.signal))
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'codex_finish',
    description: 'Complete the active Codex workflow after verification.',
    parameters: {},
    output: textOutput,
    async execute(args, exec) {
      if (authorized(exec).status !== 'planned') throw new Error('Call codex_plan successfully before finishing.')
      const result = await workflow.finish(args, await runContext(exec.agent, exec.signal))
      active.delete(exec.agent)
      return result
    },
  })))

  disposers.push(ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const request = explicitRequest(messages)
    if (request === undefined) return decision
    if (signal?.aborted) signal.throwIfAborted()
    active.set(agent, { request, context: relevantContext(agent, request), status: 'pending' })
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
