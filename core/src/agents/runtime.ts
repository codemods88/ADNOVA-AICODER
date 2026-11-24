import type {
  ArtifactDraft,
  ChatMessage,
  SavedArtifact,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from '../types'
import type { ModelGateway } from '../gateway'
import type { CommandRunner } from '../runner'
import { ToolRegistry, toolDefinitions } from '../tools'
import type { PreviewCaptureHook, ToolRequest } from '../tools'
import { EventBus, roleDescriptor } from './roles'
import type { AgentEvent, AgentRole } from './roles'
import { EMPTY_USAGE, addUsage } from '../pricing'
import { detectVerifyCommand, runVerification } from '../verify'
import type { VerifyOutcome, VerifyPlan } from '../verify'
import { randomUUID } from 'node:crypto'

export interface AgentRunOptions {
  runId?: string
  role: AgentRole
  task: string
  workspace: string
  gateway: ModelGateway
  model?: string
  runner: CommandRunner
  bus?: EventBus
  signal?: AbortSignal
  maxSteps?: number
  /** Extra context handed to the agent (project map, prior task summaries). */
  context?: string
  tools?: ToolDefinition[]
  registry?: ToolRegistry
  /** Auto-deny approvals (used by non-interactive CLI runs). */
  autoApprove?: boolean
  taskId?: string
  /** Publish events under this run id (used by the orchestrator). */
  eventRunId?: string
  /** Sub-agent runs report completion through task_finished instead. */
  emitRunFinished?: boolean
  /**
   * Run the project's own typecheck/test/build after edits and let the model
   * fix failures. On by default; skipped when no such script exists.
   */
  verify?: boolean
  /** Verification rounds before the run is reported failed (default 2). */
  verifyAttempts?: number
  /** Artifact sink and integration credentials provided by the host. */
  saveArtifact?: (artifact: ArtifactDraft) => Promise<SavedArtifact>
  githubToken?: string
  githubApiBase?: string
  /** Preview screenshot and console capture (server wiring). */
  capturePreview?: PreviewCaptureHook
  /** Masks project secret values in tool output before it reaches the model. */
  redact?: (text: string) => string
}

export interface RunResult {
  runId: string
  status: 'success' | 'failed' | 'cancelled'
  summary: string
  usage: TokenUsage
  costUsd: number
  modelId: string
  messages: ChatMessage[]
}

/**
 * A single agent run: one role, one task, one tool loop. Supports pause,
 * resume, cancellation and interactive approval of risky tool calls.
 */
export class AgentRun {
  readonly id: string
  readonly role: AgentRole
  private bus: EventBus
  private pendingApprovals = new Map<string, (approved: boolean) => void>()
  private paused = false
  private resumeWaiters: Array<() => void> = []
  private abort = new AbortController()
  private registry: ToolRegistry
  private completed = false
  status: 'idle' | 'running' | 'paused' | 'success' | 'failed' | 'cancelled' = 'idle'

  constructor(private options: AgentRunOptions) {
    this.id = options.runId ?? `run_${randomUUID()}`
    this.role = options.role
    this.bus = options.bus ?? new EventBus()
    this.registry = options.registry ?? new ToolRegistry()
  }

  get eventBus(): EventBus {
    return this.bus
  }

  private emit(event: Record<string, unknown> & { type: AgentEvent['type'] }): void {
    this.bus.emit({
      ...event,
      runId: this.options.eventRunId ?? this.id,
      taskId: (event.taskId as string | undefined) ?? this.options.taskId,
      at: Date.now(),
    } as unknown as AgentEvent)
  }

  pause(): void {
    if (this.completed) return
    this.paused = true
    this.status = 'paused'
    this.emit({ type: 'run_paused', reason: 'Paused by user' })
  }

  resume(): void {
    if (!this.paused) return
    this.paused = false
    this.status = 'running'
    for (const waiter of this.resumeWaiters.splice(0)) waiter()
    this.emit({ type: 'run_resumed' })
  }

  cancel(): void {
    this.abort.abort()
    for (const resolve of this.pendingApprovals.values()) resolve(false)
    this.pendingApprovals.clear()
    for (const waiter of this.resumeWaiters.splice(0)) waiter()
  }

  resolveApproval(callId: string, approved: boolean): boolean {
    const resolve = this.pendingApprovals.get(callId)
    if (!resolve) return false
    this.pendingApprovals.delete(callId)
    resolve(approved)
    this.emit({ type: 'approval_resolved', callId, approved })
    return true
  }

  private async waitIfPaused(): Promise<void> {
    if (!this.paused) return
    await new Promise<void>((resolve) => this.resumeWaiters.push(resolve))
  }

  private requestApproval = async (request: ToolRequest): Promise<boolean> => {
    if (this.options.autoApprove) {
      this.emit({ type: 'approval_resolved', callId: request.callId, approved: true })
      return true
    }
    this.emit({
      type: 'approval_required',
      callId: request.callId,
      name: request.name,
      reason: request.reason,
      args: request.args,
    })
    return new Promise<boolean>((resolve) => this.pendingApprovals.set(request.callId, resolve))
  }

  /** Runs the project's check and reports it like a tool call. */
  private async verifyProject(
    plan: VerifyPlan,
    round: number,
    signal?: AbortSignal,
  ): Promise<VerifyOutcome | null> {
    const callId = `verify_${round}`
    this.emit({ type: 'tool_call', callId, name: 'verify_project', args: { command: plan.command } })
    const started = Date.now()
    const outcome = await runVerification(this.options.runner, this.options.workspace, signal)
    this.emit({
      type: 'tool_result',
      callId,
      name: 'verify_project',
      ok: Boolean(outcome?.ok),
      output: outcome
        ? `${outcome.ok ? 'passed' : 'failed'} (exit ${outcome.exitCode})\n${outcome.output}`.trim()
        : 'No typecheck, test or build script found.',
      durationMs: Date.now() - started,
    })
    return outcome
  }

  async run(): Promise<RunResult> {
    const descriptor = roleDescriptor(this.options.role)
    const modelId = this.options.gateway.getModel(this.options.model).id
    const tools = this.options.tools ?? toolDefinitions()
    const maxSteps = this.options.maxSteps ?? 12
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: `${descriptor.systemPrompt}\n\nWorkspace root: ${this.options.workspace}\nAll file paths must be relative to the workspace root.`,
      },
      {
        role: 'user',
        content: this.options.context
          ? `${this.options.task}\n\n<project_context>\n${this.options.context}\n</project_context>`
          : this.options.task,
      },
    ]
    let usage: TokenUsage = EMPTY_USAGE
    let costUsd = 0
    let finalText = ''
    const maxVerifyRounds = Math.max(1, this.options.verifyAttempts ?? 2)
    let verifyRounds = 0
    let verifiedPlan: VerifyPlan | null = null
    let edited = false
    let verificationFailure: string | null = null
    this.status = 'running'
    this.emit({ type: 'run_started', role: this.options.role, task: this.options.task, modelId })

    const signal = this.options.signal
      ? AbortSignal.any([this.options.signal, this.abort.signal])
      : this.abort.signal

    try {
      for (let step = 1; step <= maxSteps; step++) {
        await this.waitIfPaused()
        if (signal.aborted) throw new AbortError()
        this.emit({ type: 'step_started', step })

        let text = ''
        const calls: ToolCall[] = []
        let stepUsage: TokenUsage | undefined
        let stepModel = modelId
        for await (const chunk of this.options.gateway.stream({
          model: this.options.model,
          messages,
          tools,
          temperature: 0.2,
          signal,
        })) {
          if (chunk.delta) {
            text += chunk.delta
            if (chunk.delta.trim()) this.emit({ type: 'assistant_delta', text: chunk.delta })
          }
          if (chunk.toolCalls?.length) calls.push(...chunk.toolCalls)
          if (chunk.usage) stepUsage = chunk.usage
          if (chunk.modelId) stepModel = chunk.modelId
          if (chunk.costUsd !== undefined) costUsd += chunk.costUsd
        }
        if (stepUsage) usage = addUsage(usage, stepUsage)
        this.emit({ type: 'usage', usage, costUsd, modelId: stepModel })
        if (text.trim()) this.emit({ type: 'assistant_message', text, step })

        if (calls.length === 0) {
          finalText = text.trim()
          // Re-detected each round so a project the agent just scaffolded is checked too.
          const plan =
            this.options.verify === false ? null : detectVerifyCommand(this.options.workspace)
          if (plan && edited && verifyRounds < maxVerifyRounds) {
            verifiedPlan = plan
            verifyRounds += 1
            const outcome = await this.verifyProject(plan, verifyRounds, signal)
            if (outcome && !outcome.ok) {
              if (verifyRounds >= maxVerifyRounds) {
                verificationFailure = outcome.output || `exit ${outcome.exitCode}`
                break
              }
              messages.push({
                role: 'user',
                content:
                  `The project's ${plan.label} command failed. Fix the cause, then finish again.\n\n` +
                  `Command: ${plan.command}\n\n${outcome.output || `(exit ${outcome.exitCode})`}`,
              })
              continue
            }
          }
          break
        }

        messages.push({
          role: 'assistant',
          content: text,
          tool_calls: calls,
        })
        for (const call of calls) {
          await this.waitIfPaused()
          if (signal.aborted) throw new AbortError()
          const args = parseArgs(call.function.arguments)
          this.emit({ type: 'tool_call', callId: call.id, name: call.function.name, args })
          const started = Date.now()
          const outcome = await this.registry.execute(call, {
            workspace: this.options.workspace,
            runner: this.options.runner,
            requestApproval: this.requestApproval,
            signal,
            runIdForApproval: () => this.id,
            saveArtifact: this.options.saveArtifact,
            githubToken: this.options.githubToken,
            githubApiBase: this.options.githubApiBase,
            capturePreview: this.options.capturePreview,
          })
          const durationMs = Date.now() - started
          if (outcome.ok && ['write_file', 'replace_in_file', 'apply_patch', 'delete_file'].includes(call.function.name)) {
            edited = true
          }
          const output = (this.options.redact ? this.options.redact(outcome.output) : outcome.output).slice(
            0,
            12_000,
          )
          this.emit({
            type: 'tool_result',
            callId: call.id,
            name: call.function.name,
            ok: outcome.ok,
            output,
            durationMs,
          })
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: outcome.ok
              ? output
              : `ERROR: ${outcome.blocked ? 'Blocked by policy. ' : ''}${output}`,
          })
        }
        finalText = text.trim()
      }

      if (verificationFailure !== null) {
        this.status = 'failed'
        this.completed = true
        const summary = `Verification failed (${verifiedPlan?.command}):\n${verificationFailure.slice(0, 2000)}`
        this.emit({ type: 'error', message: summary, fatal: true })
        if (this.options.emitRunFinished !== false) {
          this.emit({ type: 'run_finished', status: 'failed', summary })
        }
        return {
          runId: this.id,
          status: 'failed',
          summary,
          usage,
          costUsd,
          modelId,
          messages,
        }
      }

      if (verifiedPlan && verifyRounds > 0) {
        finalText = `${finalText || 'Completed'}\n\nVerified: ${verifiedPlan.command} passed.`
      }
      this.status = 'success'
      this.completed = true
      if (this.options.emitRunFinished !== false) {
        this.emit({
          type: 'run_finished',
          status: 'success',
          summary: finalText || 'Completed',
        })
      }
      return {
        runId: this.id,
        status: 'success',
        summary: finalText || 'Completed',
        usage,
        costUsd,
        modelId,
        messages,
      }
    } catch (err) {
      const cancelled = signal.aborted || err instanceof AbortError
      this.completed = true
      this.status = cancelled ? 'cancelled' : 'failed'
      const message = cancelled
        ? 'Run cancelled'
        : err instanceof Error
          ? err.message
          : String(err)
      if (!cancelled) this.emit({ type: 'error', message, fatal: true })
      if (this.options.emitRunFinished !== false) {
        this.emit({ type: 'run_finished', status: cancelled ? 'cancelled' : 'failed', summary: message })
      }
      return {
        runId: this.id,
        status: cancelled ? 'cancelled' : 'failed',
        summary: message,
        usage,
        costUsd,
        modelId,
        messages,
      }
    }
  }
}

class AbortError extends Error {
  constructor() {
    super('Aborted')
    this.name = 'AbortError'
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}
