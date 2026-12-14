import type {
  ArtifactDraft,
  ChatImage,
  ChatMessage,
  ProjectDataRecord,
  ProjectDataSummary,
  SavedArtifact,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from '../types'
import { GatewayError } from '../types'
import type { ModelGateway } from '../gateway'
import type { CommandRunner } from '../runner'
import { ToolRegistry, toolDefinitions } from '../tools'
import type { PreviewCaptureHook, ToolRequest } from '../tools'
import { EventBus, roleDescriptor } from './roles'
import type { AgentEvent, AgentRole } from './roles'
import {
  EMPTY_USAGE,
  addUsage,
  estimateMessagesTokens,
  estimateToolsTokens,
} from '../pricing'
import { detectVerifyCommands, runVerification } from '../verify'
import type { VerifyCheck, VerifyOutcome } from '../verify'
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
  /** Step ceiling; 0 or undefined means unlimited. */
  maxSteps?: number
  /** Extra context handed to the agent (project map, prior task summaries). */
  context?: string
  /** User-selected preview captures; attached only when the model supports vision. */
  images?: ChatImage[]
  tools?: ToolDefinition[]
  registry?: ToolRegistry
  /** Automatically approve every tool call without asking the user. */
  autoApprove?: boolean
  /** Root directory of the AD NOVA installation, for self-review and self-edit tools. */
  adnovaRoot?: string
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
  listProjectData?: () => Promise<ProjectDataSummary[]>
  readProjectData?: (name: string) => Promise<ProjectDataRecord>
  githubToken?: string
  githubApiBase?: string
  /** Persists durable project memory across runs. */
  remember?: (entry: { done?: string[]; next?: string[]; decisions?: string[] }) => Promise<void>
  /** Clears all project memory entries (server-side only). */
  clearMemory?: () => Promise<void>
  /** Preview screenshot and console capture (server wiring). */
  capturePreview?: PreviewCaptureHook
  /** Masks project secret values in tool output before it reaches the model. */
  redact?: (text: string) => string
  /** Whose budget the gateway resolves before every model call in this run. */
  userId?: string
  /** Monthly and daily USD allowances checked before every model call in this run. */
  budget?: {
    limitUsd: number
    spentUsd: number
    dailyLimitUsd?: number
    dailySpentUsd?: number
  }
  /** Per-run cost ceiling in USD; 0 means inherit account limits. */
  maxCostUsd?: number
  /** Per-run token ceiling; 0 means inherit account limits. */
  maxTokens?: number
  /** Per-run hard timeout in ms; 0 means default 10 minutes. */
  maxDurationMs?: number
}

export interface VerificationSummary {
  verified: boolean
  /** Labels of the checks that ran, e.g. ["typecheck", "test"]. */
  checks: string[]
}

export interface RunResult {
  runId: string
  status: 'success' | 'failed' | 'cancelled'
  summary: string
  usage: TokenUsage
  costUsd: number
  modelId: string
  messages: ChatMessage[]
  verification: VerificationSummary
  /** True when a tool call was denied approval during the run. */
  denied?: boolean
  /** True when the run failed because the model provider could not be reached. */
  providerFailed?: boolean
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
  private pendingQuestions = new Map<string, (answer: string | null) => void>()
  private paused = false
  private resumeWaiters: Array<() => void> = []
  private abort = new AbortController()
  private registry: ToolRegistry
  private completed = false
  private denied = false
  private providerFailed = false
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
    for (const resolve of this.pendingQuestions.values()) resolve(null)
    this.pendingQuestions.clear()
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

  /** Answers an `ask_user` question; null dismisses it without an answer. */
  resolveQuestion(callId: string, answer: string | null): boolean {
    const resolve = this.pendingQuestions.get(callId)
    if (!resolve) return false
    this.pendingQuestions.delete(callId)
    resolve(answer)
    this.emit({ type: 'question_answered', callId, answer })
    return true
  }

  /**
   * Stops the run once the spend produced by this run crosses a window limit.
   * The allowances are the values captured when the run was admitted.
   */
  private assertBudget(costUsd: number): void {
    const budget = this.options.budget
    if (!budget) return
    if (budget.dailyLimitUsd && budget.dailyLimitUsd > 0) {
      const dailySpent = (budget.dailySpentUsd ?? 0) + costUsd
      if (dailySpent >= budget.dailyLimitUsd) {
        throw new Error(
          `Daily budget reached during this run: $${dailySpent.toFixed(2)} of $${budget.dailyLimitUsd.toFixed(2)} used today. ` +
            'The run was stopped; it resets at midnight UTC and an administrator can raise the daily burst limit.',
        )
      }
    }
    if (budget.limitUsd > 0 && budget.spentUsd + costUsd >= budget.limitUsd) {
      throw new Error(
        `Monthly budget reached during this run: $${(budget.spentUsd + costUsd).toFixed(2)} of $${budget.limitUsd.toFixed(2)} used. ` +
          'The run was stopped; an administrator can raise the allotment or wait for the monthly reset.',
      )
    }
  }

  private async waitIfPaused(): Promise<void> {
    if (!this.paused) return
    await new Promise<void>((resolve) => this.resumeWaiters.push(resolve))
  }

  private askUser = async (request: {
    callId: string
    question: string
    options: string[]
  }): Promise<string | null> => {
    this.emit({
      type: 'question_required',
      callId: request.callId,
      question: request.question,
      options: request.options,
    })
    return new Promise<string | null>((resolve) => this.pendingQuestions.set(request.callId, resolve))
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

  /** Runs every project check in turn, reporting each like a tool call. */
  private async verifyProject(round: number, signal?: AbortSignal): Promise<VerifyOutcome | null> {
    const started = Date.now()
    return runVerification(
      this.options.runner,
      this.options.workspace,
      signal,
      180_000,
      (check: VerifyCheck) => {
        const callId = `verify_${round}_${check.plan.label}`
        this.emit({ type: 'tool_call', callId, name: 'verify_project', args: { command: check.plan.command } })
        this.emit({
          type: 'tool_result',
          callId,
          name: 'verify_project',
          ok: check.ok,
          output: `${check.ok ? 'passed' : 'failed'} (exit ${check.exitCode})\n${check.output}`.trim(),
          durationMs: Date.now() - started,
        })
      },
    )
  }

  async run(): Promise<RunResult> {
    const descriptor = roleDescriptor(this.options.role)
    const model = this.options.gateway.getModel(this.options.model)
    const modelId = model.id
    // Only vision models get the pixels; everyone else keeps the text findings.
    const seesImages = Boolean(model.supportsVision)
    const tools = this.options.tools ?? toolDefinitions()
    // 0 (or unset) means unlimited steps: the run continues until the task is
    // done, the user cancels, or a budget limit stops it.
    const maxSteps =
      this.options.maxSteps && this.options.maxSteps > 0 ? this.options.maxSteps : Number.POSITIVE_INFINITY
    const initialImages = seesImages ? this.options.images : undefined
    let messages: ChatMessage[] = [
      {
        role: 'system',
        content: `${descriptor.systemPrompt}\n\nWorkspace root: ${this.options.workspace}\nAll file paths must be relative to the workspace root.`,
      },
      {
        role: 'user',
        content: this.options.context
          ? `${this.options.task}\n\n<project_context>\n${this.options.context}\n</project_context>`
          : this.options.task,
        ...(initialImages?.length ? { images: initialImages } : {}),
      },
    ]
    let usage: TokenUsage = EMPTY_USAGE
    let costUsd = 0
    let finalText = ''
    const startedAt = Date.now()
    const maxCostUsd = this.options.maxCostUsd
    const maxTokens = this.options.maxTokens
    const maxDurationMs = this.options.maxDurationMs
    const maxVerifyRounds = Math.max(1, this.options.verifyAttempts ?? 2)
    let verifyRounds = 0
    let verifiedChecks: VerifyCheck[] = []
    const visualChanges: string[] = []
    let failedChecks: VerifyCheck[] = []
    let edited = false
    let verificationFailure: string | null = null
    /** Tracks files that repeatedly fail with ENOENT to auto-clear stale memory. */
    const failedFileReads = new Map<string, number>()
    const MAX_FAILED_READS = 3
    /** Tracks commands that repeatedly fail so the agent stops retrying them. */
    const failedCommands = new Map<string, number>()
    const MAX_FAILED_COMMANDS = 2
    /** Total failed commands across all types in this run (stops endless retry loops). */
    let totalFailedCommands = 0
    const MAX_TOTAL_FAILED_COMMANDS = 10
    /** Files the run has already changed, kept in the compaction summary. */
    const editedFiles = new Set<string>()
    this.status = 'running'
    this.emit({ type: 'run_started', role: this.options.role, task: this.options.task, modelId })

    const signal = this.options.signal
      ? AbortSignal.any([this.options.signal, this.abort.signal])
      : this.abort.signal

    try {
      for (let step = 1; step <= maxSteps; step++) {
        await this.waitIfPaused()
        if (signal.aborted) throw new AbortError()
        // Per-run time cap.
        if (maxDurationMs && Date.now() - startedAt > maxDurationMs) {
          throw new Error(
            `Run exceeded its time limit of ${Math.round(maxDurationMs / 1000)} seconds.`,
          )
        }
        this.emit({ type: 'step_started', step })

        let text = ''
        const calls: ToolCall[] = []
        let stepUsage: TokenUsage | undefined
        let stepModel = modelId
        // Keep the request inside the model's window before every call. Long
        // runs used to grow until the provider rejected the conversation
        // mid-task, which killed the run during precisely the hard parts.
        const requestBudget = Math.max(1200, Math.floor(model.contextWindow * 0.6))
        const compacted = compactMessages(messages, requestBudget, tools, [...editedFiles])
        if (compacted !== messages) {
          const dropped = Math.max(0, messages.length - compacted.length)
          messages = compacted
          this.emit({
            type: 'context_compacted',
            dropped,
            tokens: estimateMessagesTokens(messages) + estimateToolsTokens(tools),
            limit: model.contextWindow,
          })
        }
        for await (const chunk of this.options.gateway.stream({
          model: this.options.model,
          messages,
          tools,
          temperature: 0.2,
          signal,
          userId: this.options.userId,
          runId: this.id,
          budget: this.options.budget
            ? {
                ...this.options.budget,
                spentUsd: this.options.budget.spentUsd + costUsd,
                ...(this.options.budget.dailySpentUsd !== undefined
                  ? { dailySpentUsd: this.options.budget.dailySpentUsd + costUsd }
                  : {}),
              }
            : undefined,
          toolChoice: 'auto',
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
        this.assertBudget(costUsd)
        // Per-run cost cap.
        if (maxCostUsd && maxCostUsd > 0 && costUsd >= maxCostUsd) {
          throw new Error(
            `Run exceeded its cost limit of $${maxCostUsd.toFixed(2)} spent ${costUsd.toFixed(4)}.`,
          )
        }
        // Per-run token cap.
        if (maxTokens && maxTokens > 0 && usage.promptTokens + usage.completionTokens >= maxTokens) {
          throw new Error(
            `Run exceeded its token limit of ${maxTokens}.`,
          )
        }
        if (text.trim()) this.emit({ type: 'assistant_message', text, step })

        if (calls.length === 0) {
          finalText = text.trim()
          // Re-detected each round so a project the agent just scaffolded is checked too.
          const plans =
            this.options.verify === false ? [] : detectVerifyCommands(this.options.workspace)
          if (plans.length && edited && verifyRounds < maxVerifyRounds) {
            verifyRounds += 1
            const outcome = await this.verifyProject(verifyRounds, signal)
            if (outcome && !outcome.ok) {
              const failed = outcome.checks.filter((check) => !check.ok)
              if (verifyRounds >= maxVerifyRounds) {
                failedChecks = failed
                verificationFailure = outcome.output || `exit ${failed[0]?.exitCode ?? 1}`
                break
              }
              messages.push({
                role: 'user',
                content:
                  `The project's ${failed.map((check) => check.plan.label).join(' and ')} check failed. ` +
                  `Fix the cause, then finish again.\n\n${outcome.output}`,
              })
              continue
            }
            verifiedChecks = outcome?.checks ?? []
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
            listProjectData: this.options.listProjectData,
            readProjectData: this.options.readProjectData,
            githubToken: this.options.githubToken,
            githubApiBase: this.options.githubApiBase,
            capturePreview: this.options.capturePreview,
            askUser: this.askUser,
            remember: this.options.remember,
            clearMemory: this.options.clearMemory,
            adnovaRoot: this.options.adnovaRoot,
          })
          const durationMs = Date.now() - started
          if (outcome.denied) this.denied = true
          if (
            outcome.ok &&
            ['write_file', 'replace_in_file', 'apply_patch', 'delete_file', 'move_file'].includes(
              call.function.name,
            )
          ) {
            edited = true
            const changedPath = String(args.path ?? args.to ?? args.from ?? '').trim()
            if (changedPath) editedFiles.add(changedPath)
          }
          if (outcome.visual) {
            visualChanges.push(
              `${outcome.visual.route} (${outcome.visual.changedPercent.toFixed(1)}% of sampled pixels)`,
            )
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
          // Track repeated ENOENT failures on the same file to auto-clear stale memory.
          if (
            !outcome.ok &&
            call.function.name === 'read_file' &&
            /ENOENT: no such file or directory/.test(outcome.output ?? '')
          ) {
            const filePath = String(args.path ?? '')
            const count = (failedFileReads.get(filePath) ?? 0) + 1
            failedFileReads.set(filePath, count)
            if (count >= MAX_FAILED_READS) {
              if (this.options.clearMemory) {
                await this.options.clearMemory()
                failedFileReads.clear()
                messages.push({
                  role: 'user',
                  content: `Project memory was automatically cleared because the file "${filePath}" could not be found after ${count} attempts. The memory may have contained stale references.`,
                })
              }
            }
          }
          // Circuit breaker: stop the agent from retrying the same failing command endlessly.
          if (
            !outcome.ok &&
            call.function.name === 'run_command'
          ) {
            totalFailedCommands++
            if (totalFailedCommands >= MAX_TOTAL_FAILED_COMMANDS) {
              messages.push({
                role: 'user',
                content: `The run has failed ${totalFailedCommands} times running commands. Stopping to prevent endless retry loops. Please check the error messages above and fix the underlying issues (invalid package versions, missing files, etc.).`,
              })
              break
            }
            const cmd = String(args.command ?? '')
            const count = (failedCommands.get(cmd) ?? 0) + 1
            failedCommands.set(cmd, count)
            if (count >= MAX_FAILED_COMMANDS) {
              messages.push({
                role: 'user',
                content: `The command "${cmd}" has failed ${count} times. Stop retrying it — try a different approach or report the blocker to the user.`,
              })
              failedCommands.delete(cmd)
            }
          }
          // Stop the agent from retrying failing apply_patch calls endlessly.
          if (
            !outcome.ok &&
            call.function.name === 'apply_patch'
          ) {
            const count = (failedCommands.get('apply_patch') ?? 0) + 1
            failedCommands.set('apply_patch', count)
            if (count >= MAX_FAILED_COMMANDS) {
              messages.push({
                role: 'user',
                content: `The apply_patch tool has failed ${count} times. Stop retrying it — fix the patch format or report the blocker to the user.`,
              })
              failedCommands.delete('apply_patch')
            }
          }
          if (outcome.images?.length && seesImages) {
            messages.push({
              role: 'user',
              content:
                'The preview screenshot is attached. Inspect it for visual problems (layout, spacing, contrast, clipped or missing content) and fix what you find; the console and layout findings are in the tool result above.',
              images: outcome.images,
            })
          }
        }
        finalText = text.trim()
      }

      if (verificationFailure !== null) {
        // A failing project check is not a success. The agent already had its
        // repair round; ending with "success" here told the user the work was
        // done while the typecheck/test/build was still broken.
        verifiedChecks = failedChecks
        const failedLabels = failedChecks.map((check) => check.plan.label)
        const checkNames = failedLabels.length ? failedLabels.join(' and ') : 'project'
        const summary =
          `The task is not complete: the ${checkNames} check${failedLabels.length === 1 ? '' : 's'} ` +
          `${failedLabels.length === 1 ? 'still fails' : 'still fail'} after ${maxVerifyRounds} repair attempt${maxVerifyRounds === 1 ? '' : 's'}.\n\n` +
          `${verificationFailure.slice(0, 4000)}` +
          (finalText ? `\n\nLast agent message:\n${finalText}` : '')
        this.status = 'failed'
        this.completed = true
        this.emit({
          type: 'error',
          message: `Verification failed (${failedChecks.map((check) => check.plan.command).join(', ')}): ${verificationFailure.slice(0, 2000)}`,
          fatal: true,
        })
        if (this.options.emitRunFinished !== false) {
          this.emit({
            type: 'run_finished',
            status: 'failed',
            summary,
            verified: false,
            checks: failedLabels,
          })
        }
        return {
          runId: this.id,
          status: 'failed',
          summary,
          usage,
          costUsd,
          modelId,
          messages,
          verification: { verified: false, checks: failedLabels },
          denied: this.denied,
          providerFailed: this.providerFailed,
        }
      }

      const verification: VerificationSummary = {
        verified:
          verifiedChecks.length > 0 &&
          verifiedChecks.every((check) => check.ok) &&
          visualChanges.length === 0,
        checks: [
          ...verifiedChecks.map((check) => check.plan.label),
          ...visualChanges.map((change) => `visual: ${change}`),
        ],
      }
      if (verifiedChecks.length) {
        const allOk = verifiedChecks.every((check) => check.ok)
        finalText = `${finalText || 'Completed'}\n\nVerified: ${verifiedChecks
          .map((check) => check.plan.command)
          .join(', ')} ${allOk ? 'passed.' : 'failed.'}`
      }
      if (visualChanges.length) {
        finalText =
          `${finalText || 'Completed'}\n\nVisual changes against the stored baselines: ` +
          `${visualChanges.join(', ')}. Update a baseline only if the change is intended.`
      }
      this.status = 'success'
      this.completed = true
      if (this.options.emitRunFinished !== false) {
        this.emit({
          type: 'run_finished',
          status: 'success',
          summary: finalText || 'Completed',
          verified: verification.verified,
          checks: verification.checks,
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
        verification,
        denied: this.denied,
        providerFailed: this.providerFailed,
      }
    } catch (err) {
      const cancelled = signal.aborted || err instanceof AbortError
      this.completed = true
      if (!cancelled) {
        // Only transport/provider failures are retryable as provider problems.
        // Budget, context and tool errors must not be reported as such.
        this.providerFailed =
          err instanceof GatewayError &&
          (err.code === 'provider_error' ||
            err.code === 'rate_limited' ||
            err.code === 'timeout' ||
            err.code === 'no_provider')
      }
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
        verification: { verified: false, checks: [] },
        denied: this.denied,
        providerFailed: this.providerFailed,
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

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 48))}\n…[truncated to fit the model context window]`
}

/**
 * Fits the conversation into the model's window without losing the task.
 *
 * Keeps the system prompt, the original request and the newest steps, and
 * replaces the middle of a long run with a short note. Tool results are the
 * bulk of the history, and the workspace on disk already holds their effects.
 */
export function compactMessages(
  messages: ChatMessage[],
  budgetTokens: number,
  tools: ToolDefinition[] = [],
  editedFiles: string[] = [],
): ChatMessage[] {
  const available = Math.max(1200, budgetTokens - estimateToolsTokens(tools))
  if (estimateMessagesTokens(messages) <= available) return messages

  const headLimit = Math.max(400, Math.floor(available * 0.28))
  const head: ChatMessage[] = []
  let consumed = 0
  if (messages[0]?.role === 'system') {
    // The operating rules are never trimmed: dropping them turns the agent
    // into an unconstrained chat model.
    head.push({ ...messages[0] })
    consumed = 1
  }
  if (messages[consumed]?.role === 'user') {
    head.push({
      ...messages[consumed]!,
      content: truncateText(messages[consumed]!.content, headLimit * 4),
    })
    consumed += 1
  }
  const headCount = consumed
  if (messages.length <= headCount) return shrinkMessages(head, available)
  const headTokens = estimateMessagesTokens(head)
  const tailBudget = Math.max(600, available - headTokens)

  let start = messages.length - 1
  let tailTokens = estimateMessagesTokens([messages[start]!])
  while (start > headCount) {
    const previous = messages[start - 1]!
    const previousTokens = estimateMessagesTokens([previous])
    if (tailTokens + previousTokens > tailBudget) break
    start -= 1
    tailTokens += previousTokens
  }
  // A tool result without its assistant tool_calls is rejected by providers,
  // so include the assistant message that issued the calls.
  while (start > headCount && messages[start]!.role === 'tool') start -= 1

  const tail = messages.slice(start)
  const dropped = Math.max(0, start - headCount)
  const compacted: ChatMessage[] = [...head]
  if (dropped > 0) {
    const changed = [...new Set(editedFiles)].slice(-20)
    compacted.push({
      role: 'user',
      content: [
        `Context compacted: ${dropped} earlier message(s) were removed so the conversation fits the model's token window.`,
        changed.length ? `Files already written or changed: ${changed.join(', ')}.` : '',
        'Those changes are already on disk. Do not repeat completed work. Re-read a file only if you need its exact contents, then continue with what remains.',
      ]
        .filter(Boolean)
        .join('\n'),
    })
  }
  compacted.push(...tail)
  return shrinkMessages(compacted, available)
}

/** Last resort: halve the largest text block until the request fits. */
function shrinkMessages(messages: ChatMessage[], budgetTokens: number): ChatMessage[] {
  const out = messages.map((message) => ({ ...message }))
  for (let round = 0; round < 16; round++) {
    if (estimateMessagesTokens(out) <= budgetTokens) return out
    let largest = -1
    let largestChars = 0
    for (let index = 0; index < out.length; index++) {
      const message = out[index]!
      if (message.role === 'system') continue
      const size = message.content?.length ?? 0
      if (size > largestChars) {
        largest = index
        largestChars = size
      }
    }
    if (largest < 0 || largestChars < 400) break
    out[largest] = {
      ...out[largest]!,
      content: truncateText(out[largest]!.content, Math.max(200, Math.floor(largestChars / 2))),
    }
  }
  return out
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}
