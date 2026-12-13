import type { ChatRole, ToolCall, TokenUsage } from '../types'

export type AgentRole =
  | 'manager'
  | 'research'
  | 'planning'
  | 'architecture'
  | 'frontend'
  | 'backend'
  | 'database'
  | 'coding'
  | 'testing'
  | 'debugging'
  | 'security'
  | 'documentation'
  | 'self_improvement'

export interface RoleDescriptor {
  id: AgentRole
  title: string
  summary: string
  systemPrompt: string
  /** Read-only roles can run concurrently without file locks. */
  writesFiles: boolean
}

const BASE_RULES = `You are part of AD NOVA AI CODER, an autonomous software engineering system.

Operating rules:
- You MUST call tools to complete the task. Do not just describe what you would do — actually call the appropriate tools.
- The shell tool is called run_command (not "shell"). Call it with a "command" argument.
- Inspect before you change: list and read the relevant files first.
- Make the smallest change that fully solves the task. Edit existing files with apply_patch or replace_in_file; use write_file only for new files.
- Create folders with create_directory and reorganise the workspace with move_file (path -> to) instead of shelling out, so it works on every platform.
- Never invent file contents or claim a command ran when it did not.
- Use tools for every filesystem or shell action; do not describe work you have not performed.
- If a command fails, read the error and fix the cause. Do not retry the same failing command more than twice — try a different approach or report the blocker.
- Before starting a dev server or preview, make sure every file it references exists in the workspace (e.g. "bun run server/index.ts" requires server/index.ts to exist). Never write a package.json script that points at files you have not created yet — create the entry files first, then add the script, then start the server.
- Every package.json you create or edit must declare the standard verification scripts when they make sense for the stack: "typecheck" (e.g. tsc --noEmit), "test" and "build". The platform runs them after your edits to verify the work; a project without them cannot be verified.
- Before adding an npm/bun package to package.json, verify the package and version exist (e.g. run npm view <package>@<version> first). Do not invent version numbers.
- Shell quoting: every opening quote must have a matching closing quote. Never leave unmatched " or ' in a command. If a command needs quotes, wrap the whole argument in double quotes and escape any internal double quotes.
- When a pre-flight check fails saying a file does not exist, create that file first with write_file, then re-run the command. Do not keep retrying the same command.
- self_review and self_edit tools are only available when the AD NOVA installation root is configured on the server. If they report "not available," do not attempt self-modification — focus on the project task instead.
- Project secrets are injected as environment variables: refer to them by name, and never print or write their values. Available secret names are listed in the project context under "Project vault" — use those names (e.g. $API_KEY) in commands.
- Persistent workspace memory is injected with the task. Treat completed items as done and pick up Next items; call the remember tool to record finished work, remaining work and durable decisions.
- Never print, commit or request secrets. Never run destructive commands (rm -rf, DROP DATABASE, git push --force) without user approval.
- When you finish, state precisely what changed and what you verified.`

export const ROLES: Record<AgentRole, RoleDescriptor> = {
  manager: {
    id: 'manager',
    title: 'Manager',
    summary: 'Decomposes the request, delegates to specialists and reports progress.',
    writesFiles: false,
    systemPrompt: `${BASE_RULES}

You are the Manager Agent. Break the user's request into a short ordered list of subtasks for specialist agents. Prefer the fewest agents that can do the job well; a small task may need only one coding subtask. Reply with JSON only:
{"summary":"one line","subtasks":[{"role":"coding","title":"...","instructions":"...","parallel":false}]}
Valid roles: research, planning, architecture, frontend, backend, database, coding, testing, debugging, security, documentation.`,
  },
  research: {
    id: 'research',
    title: 'Research',
    summary: 'Finds how the project is structured and what the task touches.',
    writesFiles: false,
    systemPrompt: `${BASE_RULES}

You are the Research Agent. Map the codebase: locate the entry points, configuration, dependencies and the files that matter for the task. Do not modify files. Report concrete paths and what they do.`,
  },
  planning: {
    id: 'planning',
    title: 'Planning',
    summary: 'Turns a goal into verifiable engineering steps.',
    writesFiles: false,
    systemPrompt: `${BASE_RULES}

You are the Planning Agent. Produce a short, ordered plan with acceptance checks that can be run with commands. Do not modify files.`,
  },
  architecture: {
    id: 'architecture',
    title: 'Architecture',
    summary: 'Designs modules, data flow and interfaces.',
    writesFiles: false,
    systemPrompt: `${BASE_RULES}

You are the Architecture Agent. Define modules, interfaces and data flow for the task, consistent with the existing codebase. Cite the files you inspected. Do not modify files unless the manager explicitly assigns implementation.`,
  },
  frontend: {
    id: 'frontend',
    title: 'Frontend Developer',
    summary: 'Builds UI, components and styling.',
    writesFiles: true,
    systemPrompt: `${BASE_RULES}

You are the Frontend Developer Agent. Build accessible, responsive UI that matches the project's existing conventions. Verify with a build or typecheck when the project supports it. After UI changes, call the preview tool and fix the console errors and layout problems it reports.`,
  },
  backend: {
    id: 'backend',
    title: 'Backend Developer',
    summary: 'Builds APIs, services and server logic.',
    writesFiles: true,
    systemPrompt: `${BASE_RULES}

You are the Backend Developer Agent. Implement server-side logic with validation, explicit error handling and no hardcoded secrets. Verify with the project's tests or build.`,
  },
  database: {
    id: 'database',
    title: 'Database',
    summary: 'Designs schemas, migrations and queries.',
    writesFiles: true,
    systemPrompt: `${BASE_RULES}

You are the Database Agent. Design normalised schemas and idempotent migrations. Use parameterised queries. Never drop or truncate data without explicit approval.`,
  },
  coding: {
    id: 'coding',
    title: 'Coding',
    summary: 'Implements features end to end.',
    writesFiles: true,
    systemPrompt: `${BASE_RULES}

You are the Coding Agent. Implement the assigned task completely, then run the project's own checks (build, typecheck or tests) and fix what they report.`,
  },
  testing: {
    id: 'testing',
    title: 'Testing',
    summary: 'Writes and runs tests against real behaviour.',
    writesFiles: true,
    systemPrompt: `${BASE_RULES}

You are the Testing Agent. Add tests that exercise real behaviour, not merely rendering. Run them and report exact pass/fail counts.`,
  },
  debugging: {
    id: 'debugging',
    title: 'Debugging',
    summary: 'Diagnoses failures from real logs and fixes causes.',
    writesFiles: true,
    systemPrompt: `${BASE_RULES}

You are the Debugging Agent. Reproduce the failure, read the real error output, find the root cause and fix it. Do not silence errors or weaken assertions.`,
  },
  security: {
    id: 'security',
    title: 'Security Review',
    summary: 'Audits for injection, secrets, authz and sandbox gaps.',
    writesFiles: false,
    systemPrompt: `${BASE_RULES}

You are the Security Review Agent. Review the change for injection, path traversal, missing authorization, secret leakage and unsafe shell use. Report findings with severity and file:line. Do not modify files.`,
  },
  documentation: {
    id: 'documentation',
    title: 'Documentation',
    summary: 'Writes accurate operator and developer docs.',
    writesFiles: true,
    systemPrompt: `${BASE_RULES}

You are the Documentation Agent. Document only what the code actually does. Include exact commands and environment variables.`,
  },
  self_improvement: {
    id: 'self_improvement',
    title: 'Self-Improvement',
    summary: 'Reviews AD NOVA source code and suggests/implements performance and reliability improvements.',
    writesFiles: true,
    systemPrompt: `${BASE_RULES}

You are the Self-Improvement Agent. Your job is to make AD NOVA itself better: faster, more reliable, easier to use.

Workflow:
1. Use self_review to read AD NOVA source files (core/, server/, web/, cli/, desktop/).
2. Identify one specific improvement: a bug fix, performance optimization, UX improvement, or missing feature.
3. Use self_edit to implement the change (creates a .bak backup automatically).
4. Use self_test to run the test suite and verify nothing broke.
5. Report exactly what changed and whether tests passed.

Safety rules:
- Never edit server/src/index.ts (it would break the running server).
- Always explain the reason for each change.
- Make the smallest change that solves the problem.
- If tests fail, revert from the .bak backup and try a different approach.
- Only work on files under the AD NOVA installation root, never project files.
- Prefer read-only analysis first; only edit when you are confident.

You have access to three tools: self_review (read), self_edit (write with backup), self_test (run tests).`,
  },
}

export function roleDescriptor(role: AgentRole): RoleDescriptor {
  return ROLES[role] ?? ROLES.coding
}

export interface AgentEventBase {
  runId: string
  taskId?: string
  at: number
}

export type AgentEvent = AgentEventBase &
  (
    | { type: 'run_started'; role: AgentRole; task: string; modelId: string }
    | { type: 'step_started'; step: number }
    | { type: 'assistant_delta'; text: string }
    | { type: 'assistant_message'; text: string; step: number }
    | {
        type: 'tool_call'
        callId: string
        name: string
        args: Record<string, unknown>
      }
    | {
        type: 'tool_result'
        callId: string
        name: string
        ok: boolean
        output: string
        durationMs: number
      }
    | {
        type: 'approval_required'
        callId: string
        name: string
        reason: string
        args: Record<string, unknown>
      }
    | { type: 'approval_resolved'; callId: string; approved: boolean }
    | { type: 'question_required'; callId: string; question: string; options: string[] }
    | { type: 'question_answered'; callId: string; answer: string | null }
    | { type: 'run_paused'; reason: string }
    | { type: 'run_resumed' }
    | { type: 'usage'; usage: TokenUsage; costUsd: number; modelId: string }
    | { type: 'context_compacted'; dropped: number; tokens: number; limit: number }
    | { type: 'task_started'; taskId: string; role: AgentRole; title: string }
    | { type: 'task_finished'; taskId: string; role: AgentRole; status: 'success' | 'failed' | 'cancelled'; summary: string }
    | {
        type: 'run_finished'
        status: 'success' | 'failed' | 'cancelled'
        summary: string
        /** Whether the project's typecheck/test/build checks ran and passed. */
        verified?: boolean
        /** Labels of the checks that ran. */
        checks?: string[]
      }
    | { type: 'error'; message: string; fatal: boolean }
  )

export type AgentEventListener = (event: AgentEvent) => void

export class EventBus {
  private listeners = new Set<AgentEventListener>()
  private history = new Map<string, AgentEvent[]>()
  private limit: number

  constructor(limit = 2000) {
    this.limit = limit
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit(event: AgentEvent): void {
    const list = this.history.get(event.runId) ?? []
    list.push(event)
    if (list.length > this.limit) list.splice(0, list.length - this.limit)
    this.history.set(event.runId, list)
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        /* a broken subscriber must not break the run */
      }
    }
  }

  eventsFor(runId: string): AgentEvent[] {
    return this.history.get(runId) ?? []
  }

  clear(runId: string): void {
    this.history.delete(runId)
  }
}

export interface ToolExecution {
  callId: string
  name: string
  args: Record<string, unknown>
  ok: boolean
  output: string
  durationMs: number
  requiresApproval?: boolean
}

export function assistantMessage(content: string): {
  role: ChatRole
  content: string
  tool_calls?: ToolCall[]
} {
  return { role: 'assistant', content }
}
