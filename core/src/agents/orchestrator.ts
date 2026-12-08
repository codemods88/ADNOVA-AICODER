import { randomUUID } from 'node:crypto'
import type { ModelGateway } from '../gateway'
import type { CommandRunner } from '../runner'
import type {
  ArtifactDraft,
  ChatImage,
  ProjectDataRecord,
  ProjectDataSummary,
  SavedArtifact,
  TokenUsage,
} from '../types'
<<<<<<< HEAD
import { GatewayError } from '../types'
=======
>>>>>>> origin/main
import { EMPTY_USAGE, addUsage } from '../pricing'
import { AgentRun, type RunResult, type VerificationSummary } from './runtime'
import type { PreviewCaptureHook } from '../tools'
import { EventBus, ROLES, roleDescriptor } from './roles'
import type { AgentRole } from './roles'

export interface Subtask {
  id: string
  role: AgentRole
  title: string
  instructions: string
  parallel: boolean
  status: 'pending' | 'running' | 'success' | 'failed' | 'cancelled'
  summary?: string
}

export interface OrchestratorRun {
  id: string
  projectId: string
  workspace: string
  task: string
  status: 'planning' | 'running' | 'paused' | 'success' | 'failed' | 'cancelled'
  subtasks: Subtask[]
  usage: TokenUsage
  costUsd: number
  /** Whether the project's checks ran and passed for this run. */
  verification: VerificationSummary
  model?: string
  createdAt: number
  finishedAt?: number
<<<<<<< HEAD
  /** Per-run cost ceiling in USD; 0 means inherit account limits. */
  maxCostUsd?: number
  /** Per-run token ceiling; 0 means inherit account limits. */
  maxTokens?: number
  /** Per-run agent step ceiling; 0 means default 12. */
  maxSteps?: number
  /** Per-run hard timeout in ms; 0 means default 10 minutes. */
  maxDurationMs?: number
=======
>>>>>>> origin/main
}

export interface RunToolContext {
  saveArtifact?: (artifact: ArtifactDraft) => Promise<SavedArtifact>
  listProjectData?: () => Promise<ProjectDataSummary[]>
  readProjectData?: (name: string) => Promise<ProjectDataRecord>
  githubToken?: string
  githubApiBase?: string
  capturePreview?: PreviewCaptureHook
  redact?: (text: string) => string
<<<<<<< HEAD
  /** Root directory of the AD NOVA installation for self-improvement tools. */
  adnovaRoot?: string
=======
>>>>>>> origin/main
}

export interface OrchestratorOptions {
  gateway: ModelGateway
  /** A single runner, or a factory that confines commands to one project. */
  runner: CommandRunner | ((projectId: string) => CommandRunner)
  bus?: EventBus
  maxParallel?: number
  autoApprove?: boolean
  /** Per-run artifact sink and integration credentials (server wiring). */
  runTools?: (input: { projectId: string; userId?: string }) => RunToolContext
}

const PLAN_PROMPT = `Return JSON only: {"summary": string, "subtasks": [{"role": string, "title": string, "instructions": string, "parallel": boolean}]}
<<<<<<< HEAD
Choose roles from: research, planning, architecture, frontend, backend, database, coding, testing, debugging, security, documentation, self_improvement.
=======
Choose roles from: research, planning, architecture, frontend, backend, database, coding, testing, debugging, security, documentation.
>>>>>>> origin/main
Use one or two subtasks for small changes. Only mark a subtask parallel when it does not write files.`

/**
 * Coordinates specialist agents. Plans with the manager role, then executes
 * subtasks. Write-capable tasks are serialised so two agents can never modify
 * the workspace at the same time; read-only tasks may run in parallel.
 */
export class AgentOrchestrator {
  readonly bus: EventBus
  private runs = new Map<string, OrchestratorRun>()
  private agents = new Map<string, AgentRun>()
  private resumeWaiters = new Map<string, Set<() => void>>()
  private options: OrchestratorOptions

  constructor(options: OrchestratorOptions) {
    this.options = options
    this.bus = options.bus ?? new EventBus()
  }

  getRun(runId: string): OrchestratorRun | undefined {
    return this.runs.get(runId)
  }

  private runnerFor(projectId: string): CommandRunner {
    const runner = this.options.runner
    return typeof runner === 'function' ? runner(projectId) : runner
  }

  listRuns(): OrchestratorRun[] {
    return [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Agents currently working on one run (keys are `runId:subtaskId`). */
  private agentsFor(runId: string): AgentRun[] {
    const prefix = `${runId}:`
    return [...this.agents.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, agent]) => agent)
  }

  private wakeRun(runId: string): void {
    const waiters = this.resumeWaiters.get(runId)
    if (!waiters) return
    this.resumeWaiters.delete(runId)
    for (const resolve of waiters) resolve()
  }

  private async waitWhilePaused(runId: string): Promise<void> {
    while (this.runs.get(runId)?.status === 'paused') {
      await new Promise<void>((resolve) => {
        const waiters = this.resumeWaiters.get(runId) ?? new Set<() => void>()
        waiters.add(resolve)
        this.resumeWaiters.set(runId, waiters)
      })
    }
  }

  pause(runId: string): boolean {
    const run = this.runs.get(runId)
    if (!run) return false
    run.status = 'paused'
    for (const agent of this.agentsFor(runId)) agent.pause()
    return true
  }

  resume(runId: string): boolean {
    const run = this.runs.get(runId)
    if (!run) return false
    run.status = 'running'
    for (const agent of this.agentsFor(runId)) agent.resume()
    this.wakeRun(runId)
    return true
  }

  cancel(runId: string): boolean {
    const run = this.runs.get(runId)
    if (!run) return false
    run.status = 'cancelled'
    for (const agent of this.agentsFor(runId)) agent.cancel()
    for (const subtask of run.subtasks) {
      if (subtask.status === 'pending' || subtask.status === 'running') {
        subtask.status = 'cancelled'
      }
    }
    this.wakeRun(runId)
    return true
  }

  approve(runId: string, callId: string, approved: boolean): boolean {
    return this.agentsFor(runId).some((agent) => agent.resolveApproval(callId, approved))
  }

  answer(runId: string, callId: string, answer: string | null): boolean {
    return this.agentsFor(runId).some((agent) => agent.resolveQuestion(callId, answer))
  }

  async plan(task: string, options: {
    model?: string
    context?: string
    images?: ChatImage[]
    signal?: AbortSignal
    userId?: string
  } = {}): Promise<{
    summary: string
    subtasks: Subtask[]
  }> {
    const withIds = (raw: Array<Omit<Subtask, 'id' | 'status'>>): Subtask[] =>
      raw.map((subtask) => ({
        ...subtask,
        id: `task_${randomUUID().slice(0, 8)}`,
        parallel: subtask.parallel && !roleDescriptor(subtask.role).writesFiles,
        status: 'pending',
      }))
    try {
      const managerSeesImages =
        Boolean(options.images?.length) &&
        Boolean(this.options.gateway.getModel(options.model).supportsVision)
      const result = await this.options.gateway.complete({
        model: options.model,
        messages: [
          { role: 'system', content: `${roleDescriptor('manager').systemPrompt}\n\n${PLAN_PROMPT}` },
          {
            role: 'user',
            content: options.context
              ? `${task}\n\n<project_context>\n${options.context}\n</project_context>`
              : task,
            ...(managerSeesImages ? { images: options.images } : {}),
          },
        ],
        maxTokens: 1200,
        temperature: 0.1,
        signal: options.signal,
        ...(options.userId ? { userId: options.userId } : {}),
      })
      const parsed = parsePlan(result.text)
      if (parsed && parsed.subtasks.length) {
        return { summary: parsed.summary, subtasks: withIds(parsed.subtasks) }
      }
<<<<<<< HEAD
    } catch (err) {
      // Cancellation and oversized context cannot be fixed by planning again.
      // A budget refusal intentionally falls back: the sub-agent's call is
      // refused (and recorded) separately, so the run still fails visibly.
      if (
        err instanceof GatewayError &&
        (err.code === 'aborted' || err.code === 'context_overflow')
      ) {
        throw err
      }
=======
    } catch {
>>>>>>> origin/main
      /* fall through to the deterministic single-agent plan */
    }
    return {
      summary: 'Single coding task',
      subtasks: withIds([
        {
          role: 'coding',
          title: 'Implement the request',
          instructions: task,
          parallel: false,
        },
      ]),
    }
  }

  /** Starts a run in the background and returns its handle immediately. */
  start(options: {
    runId?: string
    projectId: string
    workspace: string
    task: string
    model?: string
    context?: string
    images?: ChatImage[]
    signal?: AbortSignal
    userId?: string
<<<<<<< HEAD
    /** Per-run cost ceiling in USD; 0 means inherit account limits. */
    maxCostUsd?: number
    /** Per-run token ceiling; 0 means inherit account limits. */
    maxTokens?: number
    /** Per-run agent step ceiling; 0 means default 12. */
    maxSteps?: number
    /** Per-run hard timeout in ms; 0 means default 10 minutes. */
    maxDurationMs?: number
=======
>>>>>>> origin/main
  }): OrchestratorRun {
    const run: OrchestratorRun = {
      id: options.runId ?? `arun_${randomUUID().slice(0, 12)}`,
      projectId: options.projectId,
      workspace: options.workspace,
      task: options.task,
      status: 'planning',
      subtasks: [],
      usage: EMPTY_USAGE,
      costUsd: 0,
      verification: { verified: false, checks: [] },
      model: options.model,
      createdAt: Date.now(),
    }
    this.runs.set(run.id, run)
    void this.execute(run, options)
    return run
  }

  private async execute(
    run: OrchestratorRun,
    options: {
      task: string
      model?: string
      context?: string
      images?: ChatImage[]
      signal?: AbortSignal
      userId?: string
<<<<<<< HEAD
      maxCostUsd?: number
      maxTokens?: number
      maxSteps?: number
      maxDurationMs?: number
=======
>>>>>>> origin/main
    },
  ): Promise<void> {
    const signal = options.signal
    const runTools = this.options.runTools?.({ projectId: run.projectId, userId: options.userId }) ?? {}
    try {
      const plan = await this.plan(options.task, {
        model: options.model,
        context: options.context,
        images: options.images,
        signal,
        userId: options.userId,
      })
      run.subtasks = plan.subtasks
      this.bus.emit({
        type: 'task_started',
        runId: run.id,
        taskId: 'plan',
        role: 'manager',
        title: plan.summary,
        at: Date.now(),
      })
      // Pause or cancel can arrive while the manager is planning; do not let
      // planning completion overwrite that control decision.
      await this.waitWhilePaused(run.id)
      if (run.status === 'cancelled' || signal?.aborted) {
        run.status = 'cancelled'
        for (const subtask of run.subtasks) subtask.status = 'cancelled'
      } else {
        run.status = 'running'
      }

      const summaries: string[] = []
      const verifications: VerificationSummary[] = []
      const parallel = run.subtasks.filter((t) => t.parallel)
      const sequential = run.subtasks.filter((t) => !t.parallel)
      // Handoffs write files, so a parallel task records its failure here and
      // waits for the whole batch to finish before the handoff starts.
      const deferredHandoffs = new Map<string, { result: RunResult; role: AgentRole }>()

      const makeAgent = (
        subtask: Subtask,
        role: AgentRole,
        task: string,
        suffix: string,
        extra: string,
      ) => {
        const context = [options.context, summaries.length ? `Progress so far:\n${summaries.join('\n')}` : '']
          .filter(Boolean)
          .join('\n\n')
        return new AgentRun({
          role,
          task,
          workspace: run.workspace,
          gateway: this.options.gateway,
          model: options.model,
          runner: this.runnerFor(run.projectId),
          bus: this.bus,
          signal,
          autoApprove: this.options.autoApprove,
          taskId: subtask.id,
          userId: options.userId,
          runId: `${run.id}:${subtask.id}${suffix}`,
          eventRunId: run.id,
          emitRunFinished: false,
          context: extra ? `${context}\n\n${extra}` : context,
          images: options.images,
<<<<<<< HEAD
          maxCostUsd: options.maxCostUsd,
          maxTokens: options.maxTokens,
          maxSteps: options.maxSteps,
          maxDurationMs: options.maxDurationMs,
=======
>>>>>>> origin/main
          ...runTools,
        })
      }

      const finishSubtask = (subtask: Subtask, result: RunResult) => {
        subtask.status = result.status
        subtask.summary = result.summary
        verifications.push(result.verification)
        if (result.summary) {
          summaries.push(`${subtask.role} (${subtask.title}): ${result.summary.slice(0, 500)}`)
        }
        this.bus.emit({
          type: 'task_finished',
          runId: run.id,
          taskId: subtask.id,
          role: subtask.role,
          status: eventStatus(subtask.status),
          summary: result.summary,
          at: Date.now(),
        })
      }

      const runHandoff = async (
        subtask: Subtask,
        failedResult: RunResult,
        originalRole: AgentRole,
      ): Promise<RunResult> => {
        const handoffRole: AgentRole = originalRole === 'debugging' ? 'coding' : 'debugging'
        this.bus.emit({
          type: 'task_started',
          runId: run.id,
          taskId: subtask.id,
          role: handoffRole,
          title: `Handoff: ${subtask.title}`,
          at: Date.now(),
        })
        const handoff = makeAgent(
          subtask,
          handoffRole,
          `The ${originalRole} agent did not complete this task.\n\n` +
            `Original task:\n${subtask.instructions}\n\n` +
            `Failure:\n${failedResult.summary.slice(0, 4000)}\n\n` +
            'Inspect the workspace and the failure output, fix the cause, and complete the original task. ' +
            'Do not merely restate the failure.',
          ':handoff',
          `Agent handoff from ${originalRole} after failure:\n${failedResult.summary.slice(0, 2000)}`,
        )
        this.agents.set(`${run.id}:${subtask.id}:handoff`, handoff)
        const handoffResult = await handoff.run()
        run.usage = addUsage(run.usage, handoffResult.usage)
        run.costUsd += handoffResult.costUsd
        summaries.push(`handoff from ${originalRole} after failure: ${failedResult.summary.slice(0, 500)}`)
        subtask.role = handoffRole
        return handoffResult.status === 'success'
          ? {
              ...handoffResult,
              summary: `${handoffResult.summary}\n\nRecovered by the ${handoffRole} handoff after the ${originalRole} agent failed.`,
            }
          : {
              ...handoffResult,
              summary:
                `Handoff (${handoffRole}) also failed: ${handoffResult.summary}\n\n` +
                `Original failure: ${failedResult.summary}`,
            }
      }

      const runSubtask = async (subtask: Subtask): Promise<void> => {
        if (run.status === 'cancelled') {
          subtask.status = 'cancelled'
          return
        }
        subtask.status = 'running'
        this.bus.emit({
          type: 'task_started',
          runId: run.id,
          taskId: subtask.id,
          role: subtask.role,
          title: subtask.title,
          at: Date.now(),
        })
        const agent = makeAgent(subtask, subtask.role, subtask.instructions, '', '')
        this.agents.set(`${run.id}:${subtask.id}`, agent)
        const result = await agent.run()
        const originalRole = subtask.role
        run.usage = addUsage(run.usage, result.usage)
        run.costUsd += result.costUsd
<<<<<<< HEAD
=======
        if (result.summary) {
          summaries.push(`${originalRole} (${subtask.title}): ${result.summary.slice(0, 500)}`)
        }
>>>>>>> origin/main

        // A failed specialist gets one handoff to a different agent so the run
        // can recover instead of waiting for the user to retry it manually.
        // Budget refusals and cancellations are not recoverable by retrying.
        if (!canHandoff(run, result, signal)) {
          finishSubtask(subtask, result)
          return
        }

        this.bus.emit({
          type: 'task_finished',
          runId: run.id,
          taskId: subtask.id,
          role: originalRole,
          status: 'failed',
          summary: result.summary,
          at: Date.now(),
        })
        subtask.status = 'failed'
        subtask.summary = result.summary
        if (subtask.parallel) {
          deferredHandoffs.set(subtask.id, { result, role: originalRole })
          return
        }
        finishSubtask(subtask, await runHandoff(subtask, result, originalRole))
      }

      const limit = Math.max(1, Math.min(this.options.maxParallel ?? 2, 4))
      const cancelledNow = () => run.status === 'cancelled'
      for (let i = 0; i < parallel.length; i += limit) {
        if (cancelledNow()) break
        const batch = parallel.slice(i, i + limit)
        await Promise.all(batch.map(runSubtask))
        // Every task in this batch has stopped, so a handoff can write safely.
        for (const subtask of batch) {
          const pending = deferredHandoffs.get(subtask.id)
          if (!pending) continue
          deferredHandoffs.delete(subtask.id)
          if (cancelledNow() || signal?.aborted) continue
          finishSubtask(subtask, await runHandoff(subtask, pending.result, pending.role))
        }
      }
      for (const subtask of sequential) {
        if (cancelledNow()) break
        await runSubtask(subtask)
      }

      const failed = run.subtasks.some((t) => t.status === 'failed')
      const cancelled = cancelledNow() || run.subtasks.some((t) => t.status === 'cancelled')
      run.status = cancelled ? 'cancelled' : failed ? 'failed' : 'success'
      run.finishedAt = Date.now()
      const verifiedChecks = [...new Set(verifications.flatMap((item) => item.checks))]
      run.verification = {
        checks: verifiedChecks,
        verified:
          run.status === 'success' &&
          verifiedChecks.length > 0 &&
          verifications.every((item) => item.checks.length === 0 || item.verified),
      }
      const runSummary =
        run.status === 'success'
          ? summaries.join('\n') || 'Completed'
          : 'One or more agent tasks did not complete. Inspect the activity log for details.'
      const status = eventStatus(run.status)
      const at = Date.now()
      // The manager task is opened once the plan is ready; close it with the run
      // so it cannot remain "running" after the run has finished.
      this.bus.emit({
        type: 'task_finished',
        runId: run.id,
        taskId: 'plan',
        role: 'manager',
        status,
        summary: runSummary,
        at,
      })
      this.bus.emit({
        type: 'run_finished',
        runId: run.id,
        status,
        summary: runSummary,
        verified: run.verification.verified,
        checks: run.verification.checks,
        at,
      })
    } catch (err) {
      run.status = 'failed'
      run.finishedAt = Date.now()
      const message = err instanceof Error ? err.message : String(err)
      const at = Date.now()
<<<<<<< HEAD
      // A fatal planning error leaves no subtasks; record one so the failure is
      // visible in the run view instead of appearing as an empty run.
      if (!run.subtasks.length) {
        run.subtasks = [
          {
            id: `task_${randomUUID().slice(0, 8)}`,
            role: 'planning',
            title: 'Plan the task',
            instructions: run.task,
            parallel: false,
            status: 'failed',
            summary: message.slice(0, 500),
          },
        ]
      }
=======
>>>>>>> origin/main
      this.bus.emit({
        type: 'error',
        runId: run.id,
        message,
        fatal: true,
        at,
      })
      this.bus.emit({
        type: 'task_finished',
        runId: run.id,
        taskId: 'plan',
        role: 'manager',
        status: 'failed',
        summary: message,
        at,
      })
      this.bus.emit({
        type: 'run_finished',
        runId: run.id,
        status: 'failed',
        summary: message,
        at,
      })
    } finally {
      this.wakeRun(run.id)
      for (const [key] of this.agents) {
        if (key.startsWith(`${run.id}:`)) this.agents.delete(key)
      }
    }
  }
}

function canHandoff(
  run: OrchestratorRun,
  result: RunResult,
  signal?: AbortSignal,
): boolean {
  if (result.status !== 'failed' || run.status === 'cancelled' || signal?.aborted) return false
  // These failures need an administrator or the user, not another agent retrying
  // the same blocked action. A denied approval is a user decision, so it is
  // terminal; budget refusals already are.
  if (result.denied) return false
  return !/budget|spend limit|allotment|spend cap|quota|denied|approval/i.test(result.summary)
}

function eventStatus(status: Subtask['status'] | OrchestratorRun['status']): 'success' | 'failed' | 'cancelled' {
  return status === 'success' ? 'success' : status === 'cancelled' ? 'cancelled' : 'failed'
}

function parsePlan(
  text: string,
): { summary: string; subtasks: Array<Omit<Subtask, 'id' | 'status'>> } | null {
  const cleaned = text
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: any
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return null
  }
  const rawSubtasks = Array.isArray(parsed.subtasks) ? parsed.subtasks : []
  const subtasks: Array<Omit<Subtask, 'id' | 'status'>> = []
  for (const raw of rawSubtasks.slice(0, 8)) {
    const role = String(raw?.role ?? 'coding') as AgentRole
    if (!(role in ROLES)) continue
    const instructions = String(raw?.instructions ?? raw?.title ?? '').trim()
    if (!instructions) continue
    subtasks.push({
      role,
      title: String(raw?.title ?? role),
      instructions,
      parallel: Boolean(raw?.parallel),
    })
  }
  if (!subtasks.length) return null
  return { summary: String(parsed.summary ?? 'Plan'), subtasks }
}
