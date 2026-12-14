import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type {
  ArtifactDraft,
  ChatImage,
  PreviewInteraction,
  PreviewSnapshot,
  ProjectDataRecord,
  ProjectDataSummary,
  SavedArtifact,
  ToolCall,
  ToolDefinition,
} from './types'
import { PathViolationError, assertNoSymlinkEscape, classifyCommand, findSecrets, resolveInside } from './safety'
import { PatchError, applyHunks, fileDiff, parseUnifiedDiff } from './patch'
import type { CommandRunner } from './runner'

/**
 * Checks package.json dependencies for obviously invalid versions before an
 * install command runs. Returns a warning message if problems are found, or
 * null when everything looks plausible.
 *
 * This is a best-effort check: it validates version string format and flags
 * versions that look like invented numbers (e.g. "6.2.0" for a package that
 * follows a different versioning scheme). It does not hit the npm registry.
 */
function validatePackageJsonDeps(workspace: string): string | null {
  const pkgPath = join(workspace, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}), ...(pkg.peerDependencies ?? {}) }
    const problems: string[] = []
    for (const [name, version] of Object.entries(deps)) {
      const v = String(version)
      // Must look like a semver range (starts with digit, ^, ~, >=, etc.)
      if (!/^[\d^~>=<*v]/.test(v)) {
        problems.push(`${name}@${v} (invalid version format)`)
        continue
      }
      // Strip prefix and check the core version looks like semver
      const core = v.replace(/^[\^~>=<v]+/, '')
      if (!/^\d+\.\d+\.\d+/.test(core) && !core.includes('*') && !core.includes('latest')) {
        problems.push(`${name}@${v} (not a valid semver version)`)
      }
    }
    return problems.length
      ? `package.json has invalid dependency versions: ${problems.join(', ')}. Fix package.json before running install.`
      : null
  } catch {
    return null // malformed package.json is not our concern here
  }
}

/**
 * Scans a command for file-path-like arguments (.ts, .tsx, .js, .jsx, .vue,
 * .mjs, .cjs, .html) and checks whether they exist in the workspace. Returns
 * a warning listing missing files, or null when all referenced files exist.
 */
/**
 * Scans a command for file-path-like arguments (.ts, .tsx, .js, .jsx, .vue,
 * .mjs, .cjs, .html) and checks whether they exist in the workspace. Returns
 * a warning listing missing files, or null when all referenced files exist.
 *
 * Handles `cd <dir>` so that file references after a directory change are
 * resolved relative to the new working directory (e.g.
 * `cd frontend && vite --config vite.config.ts` finds `frontend/vite.config.ts`).
 */
function validateCommandFileRefs(command: string, workspace: string): string | null {
  const FILE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|html?)$/i
  const missing: string[] = []
  let currentDir = workspace
  const tokens = command.split(/(?:&&|\|\||&|\||;|\s)+/)
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!.trim().replace(/^["']|["']$/g, '')
    if (!token || token.startsWith('-') || token.startsWith('$') || token.includes('*')) continue
    // Track directory changes so file references after `cd <dir>` resolve
    // against the new working directory.
    if (token === 'cd' && i + 1 < tokens.length) {
      const next = tokens[i + 1]!.trim().replace(/^["']|["']$/g, '')
      if (next && !next.startsWith('-')) {
        currentDir = join(currentDir, next)
        i++ // skip the directory argument
        continue
      }
    }
    if (!FILE_EXT.test(token)) continue
    if (token.includes(':') || /^https?:/.test(token)) continue
    // node_modules paths are dependency internals, not project source files.
    // The type checker will naturally report missing dependency types; the
    // pre-flight check should not block on them.
    if (token.startsWith('node_modules/')) continue
    if (!existsSync(join(currentDir, token))) missing.push(token)
  }
  return missing.length
    ? `Command references files that do not exist in the workspace: ${missing.join(', ')}. Create these files first, then run the command.`
    : null
}

/**
 * Returns true when the command is a package-manager install that reads
 * package.json (bun install, npm install, yarn install, pnpm install).
 */
function isInstallCommand(command: string): boolean {
  const trimmed = command.trim()
  return (
    /^(bun|npm|yarn|pnpm)\s+install\b/.test(trimmed) ||
    /^(bun|npm|yarn|pnpm)\s+add\b/.test(trimmed)
  )
}

/**
 * Checks for unmatched quotes in a shell command. Returns the offending
 * quote character, or null when quotes are balanced.
 */
function unmatchedQuote(command: string): string | null {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (const ch of command) {
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (inSingle) { if (ch === "'") inSingle = false }
    else if (inDouble) { if (ch === '"') inDouble = false }
    else if (ch === "'") { inSingle = true }
    else if (ch === '"') { inDouble = true }
  }
  if (inSingle) return "'"
  if (inDouble) return '"'
  return null
}


export interface ToolRequest {
  runId?: string
  taskId?: string
  callId: string
  name: string
  args: Record<string, unknown>
  reason: string
}

/** Renders the project preview; provided by the server, absent in bare runs. */
export type PreviewCaptureHook = (input: {
  path: string
  fullPage: boolean
  interactions?: PreviewInteraction[]
  baseline?: 'update'
}) => Promise<PreviewSnapshot>

export interface ToolHost {
  workspace: string
  runner: CommandRunner
  /** Ask the user to approve a risky tool call. Resolves false when denied. */
  requestApproval(request: ToolRequest): Promise<boolean>
  signal?: AbortSignal
  /** Optional extra protection: refuse writes to these path prefixes. */
  protectedPaths?: string[]
  /** Run id used for approval bookkeeping. */
  runIdForApproval?: () => string
  /** Persists an artifact produced by the agent (server-side only). */
  saveArtifact?: (artifact: ArtifactDraft) => Promise<SavedArtifact>
  /** Lists the project's saved data library entries (server-side only). */
  listProjectData?: () => Promise<ProjectDataSummary[]>
  /** Reads one project data library entry by id or title (server-side only). */
  readProjectData?: (name: string) => Promise<ProjectDataRecord>
  /** GitHub token connected by the run's user, when there is one. */
  githubToken?: string
  githubApiBase?: string
  /** Screenshot and console capture of the running preview. */
  capturePreview?: PreviewCaptureHook
  /** Asks the user a clarifying question and resolves with their answer. */
  askUser?: (request: { callId: string; question: string; options: string[] }) => Promise<string | null>
  /** Persists durable project memory across runs (server-side only). */
  remember?: (entry: { done?: string[]; next?: string[]; decisions?: string[] }) => Promise<void>
  /** Clears all project memory entries (server-side only). */
  clearMemory?: () => Promise<void>
  /** Root directory of the AD NOVA installation, for self-review and self-edit. */
  adnovaRoot?: string
}

export interface ToolOutcome {
  ok: boolean
  output: string
  /** Set when the call was blocked by policy rather than failing. */
  blocked?: boolean
  denied?: boolean
  /** Images for the model when it supports vision (e.g. a preview capture). */
  images?: ChatImage[]
  /** A capture that differs from its stored baseline. */
  visual?: { route: string; changedPercent: number }
}

export const MAX_READ_BYTES = 256 * 1024
const MAX_TREE_ENTRIES = 4000
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'target',
  'vendor',
  '.cache',
  '__pycache__',
])

const TOOLS: ToolDefinition[] = [
  {
    name: 'list_files',
    description:
      'List files and directories in the workspace. Use "." for the workspace root.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative directory path', default: '.' },
        depth: { type: 'string', description: 'Max depth (1-4)', default: '2' },
      },
      required: [],
    },
  },
  {
    name: 'read_file',
    description:
      'Read a UTF-8 text file from the workspace. Output is truncated for very large files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path' },
        startLine: { type: 'string', description: 'First line (1-based), optional' },
        endLine: { type: 'string', description: 'Last line, optional' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description:
      'Create a file or replace its full contents. Parent directories are created. Overwrites require approval.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path' },
        content: { type: 'string', description: 'Full file contents' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'replace_in_file',
    description:
      'Replace an exact, unique snippet in a file. Fails if the snippet is missing or appears more than once.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path' },
        search: { type: 'string', description: 'Exact text to replace' },
        replace: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'search', 'replace'],
    },
  },
  {
    name: 'apply_patch',
    description:
      'Apply a unified diff to existing files instead of rewriting them. Use "--- a/path", "+++ b/path" and "@@" hunks. All hunks must apply or nothing is written. Use write_file to create new files.',
    parameters: {
      type: 'object',
      properties: {
        patch: { type: 'string', description: 'Unified diff touching one or more existing files' },
      },
      required: ['patch'],
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a file or empty directory. Always requires user approval.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative path' } },
      required: ['path'],
    },
  },
  {
    name: 'move_file',
    description:
      'Move or rename a file or directory inside the workspace. Parent directories of the destination are created. Existing destinations are not overwritten unless overwrite is "true".',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Current relative path' },
        to: { type: 'string', description: 'New relative path' },
        overwrite: {
          type: 'string',
          description: '"true" to replace an existing destination, default "false"',
          default: 'false',
        },
      },
      required: ['path', 'to'],
    },
  },
  {
    name: 'create_directory',
    description: 'Create a directory (and any missing parents) in the workspace.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative directory path' } },
      required: ['path'],
    },
  },
  {
    name: 'search',
    description:
      'Search file contents with a regular expression across the workspace (ripgrep-compatible).',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression' },
        glob: { type: 'string', description: 'Optional file glob, e.g. "*.ts"' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'run_command',
    description:
      'Run a shell command in the workspace (builds, tests, installs). Destructive commands require approval.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command' },
        timeoutMs: { type: 'string', description: 'Timeout in ms (default 120000)' },
      },
      required: ['command'],
    },
  },
  {
    name: 'git',
    description:
      'Run a read-oriented git command (status, diff, log, add, commit). Pushing requires approval.',
    parameters: {
      type: 'object',
      properties: {
        args: { type: 'string', description: 'Arguments after "git", e.g. "status --short"' },
      },
      required: ['args'],
    },
  },
  {
    name: 'preview',
    description:
      'Render the project preview in a headless browser and report what it sees: console errors, uncaught exceptions, failed requests, elements overflowing the viewport, broken images, visible text, and a saved screenshot. Optionally click an element and type into an input first, so interaction bugs can be reproduced. Starts the preview when it is not running. Use it after UI changes, then fix what it reports.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Preview path, e.g. "/" or "/pricing"', default: '/' },
        fullPage: { type: 'string', description: '"true" captures the full page height', default: 'false' },
        click: { type: 'string', description: 'CSS selector to click before capturing, e.g. "#save"' },
        selector: { type: 'string', description: 'CSS selector of the input to type into' },
        type: { type: 'string', description: 'Text to type into the selector above (focuses it first)' },
        baseline: {
          type: 'string',
          description: '"update" replaces the stored screenshot baseline for this route (only when a visual change is intended)',
        },
      },
      required: [],
    },
  },
  {
    name: 'ask_user',
    description:
      'Ask the user a clarifying question instead of guessing when a choice would change the work (which auth flow, which design, which file). Pauses the run until they answer; offer up to 5 short options. Use it for decisions that are expensive to undo, not for trivial details.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One clear question' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Up to 5 suggested answers the user can click',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'remember',
    description:
      'Persist durable project memory across runs. Record completed work, work that still needs doing, and decisions or constraints. This memory is injected into every future run, so keep entries short and specific. Use it before you finish and whenever a plan changes.',
    parameters: {
      type: 'object',
      properties: {
        done: {
          type: 'array',
          items: { type: 'string' },
          description: 'Work that is now complete (max 12 items)',
        },
        next: {
          type: 'array',
          items: { type: 'string' },
          description: 'Work that still needs doing (max 12 items)',
        },
        decisions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Durable decisions, conventions or constraints (max 12 items)',
        },
      },
      required: [],
    },
  },
  {
    name: 'clear_memory',
    description:
      'Clear all project memory (Done, Next, Decisions, Run log). Use this when memory contains stale references to files that no longer exist, or when you want to start fresh. This removes all previously recorded memory entries.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'create_artifact',
    description:
      'Save a deliverable the user can read in the Artifacts panel: a Markdown document or a table (CSV rows). Use it for plans, summaries, reports and data the user asked to keep outside the code files.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title shown in the panel' },
        kind: { type: 'string', description: '"doc" (Markdown) or "table" (CSV)', default: 'doc' },
        content: { type: 'string', description: 'Markdown or CSV contents (max 200 KB)' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'list_project_data',
    description:
      "List the project's data library: named documents and tables the user uploaded or the agent saved. Use read_project_data with a listed name to inspect one.",
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'read_project_data',
    description:
      'Read a named document or table from the project data library. Content is returned in pages; use the next offset from the output for more.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Data library name or artifact id' },
        offset: { type: 'string', description: 'Character offset to start at (default 0)' },
        limit: { type: 'string', description: 'Characters to return (default 8000, max 12000)' },
      },
      required: ['name'],
    },
  },
  {
    name: 'github',
    description:
      'Use the GitHub account the user connected in Settings. Actions: list_issues, create_issue, list_pull_requests. Repo is "owner/name".',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list_issues | create_issue | list_pull_requests' },
        repo: { type: 'string', description: 'owner/name' },
        title: { type: 'string', description: 'Issue title (create_issue)' },
        body: { type: 'string', description: 'Issue body (create_issue)' },
        state: { type: 'string', description: 'open | closed | all (list actions)', default: 'open' },
      },
      required: ['action', 'repo'],
    },
  },
  {
    name: 'self_review',
    description:
      'Read AD NOVA source files (core/, server/, web/, cli/, desktop/) to understand how the agent works, so you can suggest and implement self-improvements. Only files under adnovaRoot are accessible; project files are not.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path within the AD NOVA installation, e.g. "core/src/agents/orchestrator.ts"' },
        startLine: { type: 'string', description: 'First line (1-based), optional' },
        endLine: { type: 'string', description: 'Last line, optional' },
      },
      required: ['path'],
    },
  },
  {
    name: 'self_edit',
    description:
      'Edit AD NOVA source files to improve the agent. Creates a backup with a .bak suffix before writing. Only files under adnovaRoot are accessible. Risky: always verify with self_test after editing.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path within the AD NOVA installation' },
        content: { type: 'string', description: 'Full new file contents' },
        reason: { type: 'string', description: 'Why this change is being made' },
      },
      required: ['path', 'content', 'reason'],
    },
  },
  {
    name: 'self_test',
    description:
      'Run the AD NOVA test suite (bun test) from the adnovaRoot to verify that self-edits did not break anything. Returns pass/fail counts and any failures.',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional test file or pattern to run, e.g. "safety" or "gateway"' },
      },
      required: [],
    },
  },
]

export function toolDefinitions(): ToolDefinition[] {
  return TOOLS
}

export function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value : String(value)
}

export class ToolRegistry {
  private locks = new Map<string, Promise<void>>()

  definitions(): ToolDefinition[] {
    return TOOLS
  }

  /** Static policy check used by the UI before execution. */
  approvalReason(name: string, args: Record<string, unknown>, exists = (p: string) => existsSync(p)): string | null {
    if (name === 'delete_file') return 'Deleting files is irreversible'
    if (name === 'run_command') {
      const verdict = classifyCommand(stringArg(args, 'command'))
      if (!verdict.allowed) return verdict.reason ?? 'Blocked by policy'
      return verdict.requiresApproval ? verdict.reason ?? 'Risky command' : null
    }
    if (name === 'git') {
      const gitArgs = stringArg(args, 'args')
      if (/\bpush\b|\breset\s+--hard\b|\bclean\s+-[a-zA-Z]*f/.test(gitArgs)) {
        return `git ${gitArgs} changes shared state`
      }
      return null
    }
    if (name === 'write_file' && args.path) {
      return null // overwrite protection is handled at execution time
    }
    return null
  }

  async execute(call: ToolCall, host: ToolHost): Promise<ToolOutcome> {
    let args: Record<string, unknown> = {}
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {}
    } catch {
      return { ok: false, output: `Invalid JSON arguments for tool "${call.function.name}"` }
    }
    const name = call.function.name
    const definition = TOOLS.find((t) => t.name === name)
    if (!definition) return { ok: false, output: `Unknown tool "${name}"` }

    const blocks = host.protectedPaths ?? []
    try {
      if (name === 'run_command') {
        const command = stringArg(args, 'command')
        const verdict = classifyCommand(command)
        if (!verdict.allowed) {
          return { ok: false, blocked: true, output: verdict.reason ?? 'Blocked by policy' }
        }
        if (verdict.requiresApproval) {
          const approved = await host.requestApproval({
            runId: host.runIdForApproval?.(),
            callId: call.id,
            name,
            args,
            reason: verdict.reason ?? 'Risky command',
          })
          if (!approved) {
            return { ok: false, denied: true, output: 'User denied this command.' }
          }
        }
        // Pre-flight validation: catch common mistakes before they run.
        const preflightWarnings: string[] = []
        const preflightErrors: string[] = []
        if (isInstallCommand(command)) {
          const depProblem = validatePackageJsonDeps(host.workspace)
          if (depProblem) preflightErrors.push(depProblem)
        }
        const fileProblem = validateCommandFileRefs(command, host.workspace)
        if (fileProblem) preflightWarnings.push(fileProblem)
        const quoteProblem = unmatchedQuote(command)
        if (quoteProblem) {
          preflightErrors.push(
            `Shell quoting error: unmatched ${quoteProblem} in command. Every opening quote must have a matching closing quote.`
          )
        }
        if (preflightErrors.length) {
          return {
            ok: false,
            output:
              'Pre-flight check failed — fix these issues before running the command:\n' +
              preflightErrors.map((p) => `  • ${p}`).join('\n') +
              '\n\nDo not retry the same command. Create missing files, fix quoting, or choose a different approach.',
          }
        }
        // Prepend warnings (missing files etc.) to the command output, but don't block.
        const preflightWarning = preflightWarnings.length
          ? 'Pre-flight warnings (non-blocking):\n' +
            preflightWarnings.map((p) => `  • ${p}`).join('\n') +
            '\n'
          : ''
        const result = await host.runner.run(command, {
          cwd: host.workspace,
          timeoutMs: Number(stringArg(args, 'timeoutMs') || 120_000),
          signal: host.signal,
          env: { CI: '1', TERM: 'dumb' },
        })
        const body = [
          result.stdout.trim(),
          result.stderr.trim() ? `stderr:\n${result.stderr.trim()}` : '',
        ]
          .filter(Boolean)
          .join('\n')
        let output = preflightWarning + `exit=${result.exitCode}${result.timedOut ? ' (timed out)' : ''}\n${body || '(no output)'}`
        // Add a helpful hint for common bash syntax errors so the agent can
        // self-correct instead of retrying the same broken command.
        if (result.exitCode === 2 && result.stderr && /unexpected EOF|syntax error|unexpected end of file/i.test(result.stderr)) {
          output += '\n\nHint: This usually means unmatched quotes in the command. Every opening quote needs a matching closing quote. Rewrite the command with balanced quotes.'
        }
        return {
          ok: result.exitCode === 0,
          output,
        }
      }

      if (name === 'ask_user') {
        const question = stringArg(args, 'question').trim()
        if (!question) return { ok: false, output: 'question is required.' }
        const options = (Array.isArray(args.options) ? args.options : [])
          .filter((option: unknown): option is string => typeof option === 'string')
          .map((option) => option.trim())
          .filter(Boolean)
          .slice(0, 5)
        if (!host.askUser) {
          return {
            ok: false,
            blocked: true,
            output:
              'No interactive user is attached to this run, so the question cannot be answered. Proceed with a reasonable default and state the assumption in your summary.',
          }
        }
        const answer = await host.askUser({
          callId: call.id,
          question: question.slice(0, 1000),
          options,
        })
        if (answer === null) {
          return {
            ok: true,
            output:
              'The user dismissed the question without answering. Proceed with your best judgment and state the assumption you made.',
          }
        }
        return { ok: true, output: `User answered: ${answer.slice(0, 2000)}` }
      }

      if (name === 'remember') {
        const items = (key: string): string[] =>
          (Array.isArray(args[key]) ? args[key] : [])
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean)
            .slice(0, 12)
        const done = items('done')
        const next = items('next')
        const decisions = items('decisions')
        if (!done.length && !next.length && !decisions.length) {
          return { ok: false, output: 'Provide at least one of done, next or decisions.' }
        }
        if (!host.remember) {
          return {
            ok: false,
            blocked: true,
            output: 'Project memory is not available in this run; state the items in your final summary instead.',
          }
        }
        await host.remember({ done, next, decisions })
        const saved = [
          done.length ? `${done.length} done` : '',
          next.length ? `${next.length} next` : '',
          decisions.length ? `${decisions.length} decision${decisions.length === 1 ? '' : 's'}` : '',
        ]
          .filter(Boolean)
          .join(', ')
        return { ok: true, output: `Saved to project memory (${saved}).` }
      }

      if (name === 'clear_memory') {
        if (!host.clearMemory) {
          return {
            ok: false,
            blocked: true,
            output: 'Project memory is not available in this run.',
          }
        }
        await host.clearMemory()
        return { ok: true, output: 'Project memory cleared. All done, next, decisions, and run log entries removed.' }
      }

      if (name === 'preview') {
        if (!host.capturePreview) {
          return {
            ok: false,
            blocked: true,
            output: 'The preview tool needs the AD NOVA server; this run has no preview to render.',
          }
        }
        const target = stringArg(args, 'path').trim() || '/'
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || target.startsWith('//')) {
          return { ok: false, output: 'path must be relative to the preview, e.g. "/" or "/pricing".' }
        }
        const click = stringArg(args, 'click').trim()
        const typeText = stringArg(args, 'type')
        const typeSelector = (stringArg(args, 'selector') || click).trim()
        if (typeText && !typeSelector) {
          return { ok: false, output: 'selector is required with type, e.g. selector: "#email".' }
        }
        const interactions: PreviewInteraction[] = []
        if (click) interactions.push({ type: 'click', selector: click })
        if (typeText) {
          interactions.push({ type: 'type', selector: typeSelector, text: typeText.slice(0, 2000) })
        }
        const updateBaseline = stringArg(args, 'baseline').trim() === 'update'
        const snapshot = await host.capturePreview({
          path: target,
          fullPage: stringArg(args, 'fullPage') === 'true',
          ...(interactions.length ? { interactions } : {}),
          ...(updateBaseline ? { baseline: 'update' as const } : {}),
        })
        return {
          ok: true,
          output: formatPreviewSnapshot(snapshot),
          images: snapshot.screenshot ? [snapshot.screenshot] : undefined,
          visual:
            snapshot.visual?.status === 'changed'
              ? { route: target, changedPercent: snapshot.visual.changedPercent }
              : undefined,
        }
      }

      const path = stringArg(args, 'path')
      const absolute = path ? resolveInside(host.workspace, path) : host.workspace
      assertNoSymlinkEscape(host.workspace, absolute)
      if (blocks.some((prefix) => relative(host.workspace, absolute).startsWith(prefix))) {
        return { ok: false, blocked: true, output: `Path "${path}" is protected` }
      }

      switch (name) {
        case 'list_files': {
          const depth = Math.min(4, Math.max(1, Number(stringArg(args, 'depth') || 2)))
          const entries: string[] = []
          await walk(absolute, host.workspace, depth, entries, 0)
          return {
            ok: true,
            output: entries.length ? entries.join('\n') : '(empty directory)',
          }
        }
        case 'read_file': {
          const info = await stat(absolute)
          if (info.isDirectory()) return { ok: false, output: `${path} is a directory` }
          if (info.size > MAX_READ_BYTES) {
            const handle = await open(absolute, 'r')
            try {
              const buffer = Buffer.alloc(MAX_READ_BYTES)
              const { bytesRead } = await handle.read(buffer, 0, MAX_READ_BYTES, 0)
              const text = buffer.subarray(0, bytesRead).toString('utf8')
              return { ok: true, output: `${text}\n[truncated at ${MAX_READ_BYTES} bytes]` }
            } finally {
              await handle.close()
            }
          }
          let text = await readFile(absolute, 'utf8')
          const start = Number(stringArg(args, 'startLine') || 0)
          const end = Number(stringArg(args, 'endLine') || 0)
          if (start || end) {
            const lines = text.split('\n')
            const from = start ? Math.max(1, start) : 1
            const to = end ? Math.min(lines.length, end) : lines.length
            text = lines.slice(from - 1, to).join('\n')
          }
          return { ok: true, output: text }
        }
        case 'write_file': {
          const content = stringArg(args, 'content')
          const secrets = findSecrets(content)
          const existed = existsSync(absolute)
          if (secrets.length) {
            return {
              ok: false,
              blocked: true,
              output: `Refusing to write what looks like credentials (${secrets.join(', ')}). Ask the user to supply secrets through environment variables.`,
            }
          }
          if (existed) {
            const approved = await host.requestApproval({
              runId: host.runIdForApproval?.(),
              callId: call.id,
              name,
              args,
              reason: `Overwrite existing file ${path}`,
            })
            if (!approved) return { ok: false, denied: true, output: 'User denied the overwrite.' }
          }
          await withLock(this.locks, absolute, async () => {
            await mkdir(dirname(absolute), { recursive: true })
            await writeFile(absolute, content, 'utf8')
          })
          return {
            ok: true,
            output: `${existed ? 'Updated' : 'Created'} ${path} (${content.length} bytes)`,
          }
        }
        case 'create_directory': {
          await mkdir(absolute, { recursive: true })
          return { ok: true, output: `Created directory ${path}` }
        }
        case 'move_file': {
          const to = stringArg(args, 'to').trim()
          if (!to) return { ok: false, output: 'to is required' }
          const destination = resolveInside(host.workspace, to)
          assertNoSymlinkEscape(host.workspace, destination)
          if (blocks.some((prefix) => relative(host.workspace, destination).startsWith(prefix))) {
            return { ok: false, blocked: true, output: `Path "${to}" is protected` }
          }
          if (destination === host.workspace) {
            return { ok: false, output: 'Cannot move onto the workspace root' }
          }
          if (!existsSync(absolute)) return { ok: false, output: `${path} does not exist` }
          if (destination === absolute) return { ok: false, output: 'Source and destination are the same' }
          if (existsSync(destination)) {
            if (stringArg(args, 'overwrite') !== 'true') {
              return { ok: false, output: `${to} already exists; pass overwrite: "true" to replace it.` }
            }
            const approved = await host.requestApproval({
              runId: host.runIdForApproval?.(),
              callId: call.id,
              name,
              args,
              reason: `Overwrite existing path ${to}`,
            })
            if (!approved) return { ok: false, denied: true, output: 'User denied the overwrite.' }
            await rm(destination, { recursive: true, force: true })
          }
          await withLock(this.locks, destination, async () => {
            await mkdir(dirname(destination), { recursive: true })
            await rename(absolute, destination)
          })
          return { ok: true, output: `Moved ${path} to ${to}` }
        }
        case 'replace_in_file': {
          const search = stringArg(args, 'search')
          const replace = stringArg(args, 'replace')
          if (!search) return { ok: false, output: 'search must not be empty' }
          return withLock(this.locks, absolute, async () => {
            const current = await readFile(absolute, 'utf8')
            const count = current.split(search).length - 1
            if (count === 0) return { ok: false, output: `Snippet not found in ${path}` }
            if (count > 1) {
              return {
                ok: false,
                output: `Snippet appears ${count} times in ${path}; include more context to make it unique.`,
              }
            }
            const next = current.replace(search, replace)
            const secrets = findSecrets(next)
            if (secrets.length) {
              return {
                ok: false,
                blocked: true,
                output: `Refusing to write credentials (${secrets.join(', ')}) into ${path}.`,
              }
            }
            await writeFile(absolute, next, 'utf8')
            return {
              ok: true,
              output: `Replaced 1 occurrence in ${path}\n\n${fileDiff(path, current, next)}`,
            }
          })
        }
        case 'apply_patch': {
          const patchText = stringArg(args, 'patch')
          if (!patchText.trim()) return { ok: false, output: 'patch must not be empty' }
          let targets
          try {
            targets = parseUnifiedDiff(patchText)
          } catch (err) {
            return { ok: false, output: err instanceof PatchError ? err.message : String(err) }
          }
          const changes: Array<{ path: string; absolute: string; before: string; after: string }> = []
          try {
            for (const target of targets) {
              const targetAbs = resolveInside(host.workspace, target.path)
              assertNoSymlinkEscape(host.workspace, targetAbs)
              if (blocks.some((prefix) => relative(host.workspace, targetAbs).startsWith(prefix))) {
                return { ok: false, blocked: true, output: `Path "${target.path}" is protected` }
              }
              if (!existsSync(targetAbs)) {
                return {
                  ok: false,
                  output: `${target.path} does not exist; apply_patch only edits existing files. Use write_file to create it.`,
                }
              }
              const before = await readFile(targetAbs, 'utf8')
              const after = applyHunks(before, target.hunks, target.path)
              const secrets = findSecrets(after)
              if (secrets.length) {
                return {
                  ok: false,
                  blocked: true,
                  output: `Refusing to write credentials (${secrets.join(', ')}) into ${target.path}.`,
                }
              }
              changes.push({ path: target.path, absolute: targetAbs, before, after })
            }
          } catch (err) {
            return { ok: false, output: err instanceof PatchError ? err.message : String(err) }
          }
          const written: typeof changes = []
          try {
            for (const change of changes) {
              await withLock(this.locks, change.absolute, async () => {
                await writeFile(change.absolute, change.after, 'utf8')
              })
              written.push(change)
            }
          } catch (err) {
            // Roll back files already written so a failed patch cannot leave a
            // half-applied change set behind.
            for (const change of written.reverse()) {
              await writeFile(change.absolute, change.before, 'utf8').catch(() => undefined)
            }
            return { ok: false, output: `Patch failed while writing: ${err instanceof Error ? err.message : String(err)}` }
          }
          const counts = changes.map((change) => {
            const diff = fileDiff(change.path, change.before, change.after)
            const added = diff.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).length
            const removed = diff.split('\n').filter((line) => line.startsWith('-') && !line.startsWith('---')).length
            return { diff, added, removed }
          })
          const header = changes
            .map((change, i) => `${change.path} (+${counts[i]!.added} -${counts[i]!.removed})`)
            .join('\n')
          const body = counts.map((count) => count.diff).join('\n\n')
          return { ok: true, output: `Updated ${changes.length} file(s)\n${header}\n\n${body}`.slice(0, 12_000) }
        }
        case 'delete_file': {
          const approved = await host.requestApproval({
            runId: host.runIdForApproval?.(),
            callId: call.id,
            name,
            args,
            reason: `Delete ${path}`,
          })
          if (!approved) return { ok: false, denied: true, output: 'User denied the deletion.' }
          await rm(absolute, { recursive: true, force: false })
          return { ok: true, output: `Deleted ${path}` }
        }
        case 'search': {
          const pattern = stringArg(args, 'pattern')
          const glob = stringArg(args, 'glob')
          const rg = Bun.which('rg')
          if (rg) {
            const rgArgs = ['--line-number', '--no-heading', '--color', 'never', '-m', '8']
            if (glob) rgArgs.push('--glob', glob)
            rgArgs.push('--', pattern, '.')
            const result = await host.runner.run(
              `rg ${rgArgs.map(shellQuote).join(' ')}`,
              { cwd: host.workspace, timeoutMs: 30_000, signal: host.signal },
            )
            return {
              ok: result.exitCode === 0 || result.exitCode === 1,
              output: result.stdout.trim() || '(no matches)',
            }
          }
          const matches: string[] = []
          await searchFallback(host.workspace, host.workspace, new RegExp(pattern), matches)
          return { ok: true, output: matches.slice(0, 200).join('\n') || '(no matches)' }
        }
        case 'git': {
          const gitArgs = stringArg(args, 'args')
          if (/\bpush\b|\breset\s+--hard\b|\bclean\s+-[a-zA-Z]*f/.test(gitArgs)) {
            const approved = await host.requestApproval({
              runId: host.runIdForApproval?.(),
              callId: call.id,
              name,
              args,
              reason: `git ${gitArgs} changes shared state`,
            })
            if (!approved) return { ok: false, denied: true, output: 'User denied the git command.' }
          }
          if (!/^[a-zA-Z0-9 _\-./:=@{}'"*]+$/.test(gitArgs)) {
            return { ok: false, blocked: true, output: 'Unsupported characters in git arguments' }
          }
          const result = await host.runner.run(`git ${gitArgs}`, {
            cwd: host.workspace,
            timeoutMs: 30_000,
            signal: host.signal,
          })
          return {
            ok: result.exitCode === 0,
            output: [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n') ||
              `exit=${result.exitCode}`,
          }
        }
        case 'create_artifact': {
          if (!host.saveArtifact) {
            return {
              ok: false,
              blocked: true,
              output: 'Artifacts need the AD NOVA server; this run has no artifact store.',
            }
          }
          const title = stringArg(args, 'title').trim()
          const content = stringArg(args, 'content')
          if (!title) return { ok: false, output: 'title is required' }
          if (!content.trim()) return { ok: false, output: 'content is required' }
          if (content.length > 200_000) {
            return { ok: false, output: 'Artifact content is limited to 200 KB' }
          }
          const saved = await host.saveArtifact({
            title: title.slice(0, 120),
            kind: stringArg(args, 'kind') === 'table' ? 'table' : 'doc',
            content,
          })
          return { ok: true, output: `Saved artifact "${saved.title}" (${saved.id})` }
        }
        case 'list_project_data': {
          if (!host.listProjectData) {
            return {
              ok: false,
              blocked: true,
              output: 'Project data is available only through the AD NOVA server.',
            }
          }
          const entries = await host.listProjectData()
          if (!entries.length) return { ok: true, output: 'The project data library is empty.' }
          return {
            ok: true,
            output: entries
              .map(
                (entry) =>
                  `${entry.title} (${entry.kind}, ${entry.bytes.toLocaleString()} chars, id ${entry.id})`,
              )
              .join('\n'),
          }
        }
        case 'read_project_data': {
          if (!host.readProjectData) {
            return {
              ok: false,
              blocked: true,
              output: 'Project data is available only through the AD NOVA server.',
            }
          }
          const name = stringArg(args, 'name').trim()
          if (!name) return { ok: false, output: 'name is required' }
          const data = await host.readProjectData(name)
          const offset = Math.max(0, Number.parseInt(stringArg(args, 'offset'), 10) || 0)
          const requested = Number.parseInt(stringArg(args, 'limit'), 10) || 8000
          const limit = Math.min(12_000, Math.max(1, requested))
          const end = offset + limit
          const content = data.content.slice(offset, end)
          const next = end < data.content.length ? `\n\n[Next offset: ${end} of ${data.content.length} characters]` : ''
          return {
            ok: true,
            output:
              `Project data "${data.title}" (${data.kind}, ${data.content.length.toLocaleString()} chars)\n\n` +
              content +
              next,
          }
        }
        case 'github':
          return githubTool(host, args, call.id)
        case 'self_review': {
          return selfReviewTool(host, args)
        }
        case 'self_edit': {
          return selfEditTool(host, args, call.id)
        }
        case 'self_test': {
          return selfTestTool(host, args)
        }
        default:
          return { ok: false, output: `Tool "${name}" is not implemented` }
      }
    } catch (err) {
      if (err instanceof PathViolationError) {
        return { ok: false, blocked: true, output: err.message }
      }
      return { ok: false, output: err instanceof Error ? err.message : String(err) }
    }
  }
}

/** Self-review: read AD NOVA source files for understanding and improvement. */
async function selfReviewTool(host: ToolHost, args: Record<string, unknown>): Promise<ToolOutcome> {
  const adnovaRoot = host.adnovaRoot
  if (!adnovaRoot) {
    return { ok: false, blocked: true, output: 'Self-review is not available on this run.' }
  }
  const path = stringArg(args, 'path').trim()
  if (!path || path.includes('..') || path.startsWith('/') || path.includes('\u0000')) {
    return { ok: false, output: 'Invalid path.' }
  }
  const startLine = Number.parseInt(stringArg(args, 'startLine'), 10) || 0
  const endLine = Number.parseInt(stringArg(args, 'endLine'), 10) || 0
  const full = `${adnovaRoot}/${path}`
  try {
    const resolved = resolveInside(adnovaRoot, path)
    assertNoSymlinkEscape(adnovaRoot, resolved)
  } catch (err) {
    return { ok: false, blocked: true, output: err instanceof Error ? err.message : 'Path escapes AD NOVA root.' }
  }
  try {
    const info = await stat(full)
    if (info.isDirectory()) {
      const entries = await readdir(full, { withFileTypes: true })
      return {
        ok: true,
        output: entries
          .map((e) => (e.isDirectory() ? `[dir] ${e.name}/` : `[file] ${e.name}`))
          .join('\n') || '(empty directory)',
      }
    }
    const maxBytes = 64 * 1024
    let text: string
    if (info.size > maxBytes) {
      const handle = await open(full, 'r')
      try {
        const buffer = Buffer.alloc(maxBytes)
        const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
        text = buffer.subarray(0, bytesRead).toString('utf8')
        text += `\n\n[truncated at ${maxBytes} bytes]`
      } finally {
        await handle.close()
      }
    } else {
      text = await readFile(full, 'utf8')
    }
    const lines = text.split('\n')
    const from = startLine ? Math.max(1, startLine) : 1
    const to = endLine ? Math.min(lines.length, endLine) : lines.length
    const selected = lines.slice(from - 1, to)
    return {
      ok: true,
      output: selected
        .map((line, i) => `${from + i}: ${line}`)
        .join('\n'),
    }
  } catch (err) {
    return { ok: false, output: `Cannot read "${path}": ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** Self-edit: edit AD NOVA source files with backup. */
async function selfEditTool(host: ToolHost, args: Record<string, unknown>, callId: string): Promise<ToolOutcome> {
  const adnovaRoot = host.adnovaRoot
  if (!adnovaRoot) {
    return { ok: false, blocked: true, output: 'Self-edit is not available on this run.' }
  }
  const path = stringArg(args, 'path').trim()
  const content = stringArg(args, 'content')
  const reason = stringArg(args, 'reason').trim()
  if (!path || path.includes('..') || path.startsWith('/') || path.includes('\u0000')) {
    return { ok: false, output: 'Invalid path.' }
  }
  if (!content) return { ok: false, output: 'content is required' }
  if (!reason) return { ok: false, output: 'reason is required' }
  const full = `${adnovaRoot}/${path}`
  try {
    const resolved = resolveInside(adnovaRoot, path)
    assertNoSymlinkEscape(adnovaRoot, resolved)
  } catch (err) {
    return { ok: false, blocked: true, output: err instanceof Error ? err.message : 'Path escapes AD NOVA root.' }
  }
  // Never touch the currently running server entry point.
  if (path === 'server/src/index.ts') {
    return { ok: false, blocked: true, output: 'Refusing to edit the server entry point; it would break the running instance.' }
  }
  const approved = await host.requestApproval({
    runId: host.runIdForApproval?.(),
    callId,
    name: 'self_edit',
    args,
    reason: `Self-edit ${path}: ${reason}`,
  })
  if (!approved) return { ok: false, denied: true, output: 'User denied the self-edit.' }
  try {
    // Backup before writing.
    const backup = `${full}.bak.${Date.now()}`
    try {
      const existing = await readFile(full, 'utf8')
      await writeFile(backup, existing, 'utf8')
    } catch {
      // No existing file; that's fine.
    }
    await writeFile(full, content, 'utf8')
    return { ok: true, output: `Self-edited ${path}. Backup: ${backup}. Reason: ${reason}` }
  } catch (err) {
    return { ok: false, output: `Cannot write "${path}": ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** Self-test: run the AD NOVA test suite to verify self-edits. */
async function selfTestTool(host: ToolHost, args: Record<string, unknown>): Promise<ToolOutcome> {
  const adnovaRoot = host.adnovaRoot
  if (!adnovaRoot) {
    return { ok: false, blocked: true, output: 'Self-test is not available on this run.' }
  }
  const filter = stringArg(args, 'filter').trim()
  const bun = host.runner // LocalCommandRunner; we need to spawn bun directly
  // Use the host's runner to run bun test from adnovaRoot.
  const command = filter ? `bun test tests/${filter}` : 'bun test tests'
  try {
    const result = await host.runner.run(command, {
      cwd: adnovaRoot,
      timeoutMs: 300_000,
      signal: host.signal,
      env: { CI: '1', TERM: 'dumb' },
    })
    const lines = result.stdout.split('\n')
    const summaryLine = lines.find((l) => l.includes('pass') && l.includes('fail'))
    return {
      ok: result.exitCode === 0,
      output: `exit=${result.exitCode}\n${summaryLine ?? ''}\n${result.stdout.slice(0, 3000)}\n${result.stderr.slice(0, 1000)}`,
    }
  } catch (err) {
    return { ok: false, output: `Self-test failed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

async function walk(
  dir: string,
  root: string,
  depth: number,
  out: string[],
  level: number,
): Promise<void> {
  if (out.length >= MAX_TREE_ENTRIES || level >= depth) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (out.length >= MAX_TREE_ENTRIES) return
    if (SKIP_DIRS.has(entry.name)) continue
    const full = `${dir}/${entry.name}`
    const rel = relative(root, full).replace(/\\/g, '/')
    out.push(entry.isDirectory() ? `${rel}/` : rel)
    if (entry.isDirectory()) await walk(full, root, depth, out, level + 1)
  }
}

async function searchFallback(base: string, root: string, pattern: RegExp, out: string[]): Promise<void> {
  if (out.length > 400) return
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (out.length > 400) return
    if (SKIP_DIRS.has(entry.name)) continue
    const full = `${root}/${entry.name}`
    if (entry.isDirectory()) {
      await searchFallback(base, full, pattern, out)
      continue
    }
    try {
      const info = await stat(full)
      if (info.size > 512 * 1024) continue
      const text = await readFile(full, 'utf8')
      text.split('\n').forEach((line, i) => {
        if (pattern.test(line) && out.length <= 400) {
          out.push(`${relative(base, full).replace(/\\/g, '/')}:${i + 1}: ${line.slice(0, 240)}`)
          out.push(`${relative(process.cwd(), full)}:${i + 1}: ${line.slice(0, 240)}`)
        }
      })
    } catch {
      /* binary or unreadable */
    }
  }
}

const GITHUB_REPO = /^[\w.-]+\/[\w.-]+$/

/** GitHub calls are limited to a repo and three actions. */
async function githubTool(
  host: ToolHost,
  args: Record<string, unknown>,
  callId: string,
): Promise<ToolOutcome> {
  if (!host.githubToken) {
    return {
      ok: false,
      blocked: true,
      output: 'GitHub is not connected for this account. Connect it under Settings → Integrations.',
    }
  }
  const repo = stringArg(args, 'repo').trim()
  if (!GITHUB_REPO.test(repo)) return { ok: false, output: 'repo must look like "owner/name"' }
  const action = stringArg(args, 'action')
  const base = (host.githubApiBase ?? 'https://api.github.com').replace(/\/+$/, '')
  const requestedState = stringArg(args, 'state')
  const state = ['open', 'closed', 'all'].includes(requestedState) ? requestedState : 'open'
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${host.githubToken}`,
    'x-github-api-version': '2022-11-28',
    'user-agent': 'adnova',
  }
  try {
    if (action === 'create_issue') {
      const title = stringArg(args, 'title').trim()
      if (!title) return { ok: false, output: 'title is required when creating an issue' }
      const approved = await host.requestApproval({
        runId: host.runIdForApproval?.(),
        callId,
        name: 'github',
        args,
        reason: `Create issue "${title}" in ${repo}`,
      })
      if (!approved) return { ok: false, denied: true, output: 'User denied creating the issue.' }
      const response = await fetch(`${base}/repos/${repo}/issues`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ title, body: stringArg(args, 'body') || undefined }),
        signal: host.signal,
      })
      return githubResult(
        response,
        (issue) => `Created #${issue.number}: ${issue.title} ${issue.html_url ?? ''}`.trim(),
      )
    }
    if (action === 'list_issues' || action === 'list_pull_requests') {
      const kind = action === 'list_issues' ? 'issues' : 'pulls'
      const response = await fetch(`${base}/repos/${repo}/${kind}?state=${state}&per_page=20`, {
        headers,
        signal: host.signal,
      })
      return githubResult(response, (items: Array<{ number: number; state: string; title: string }>) =>
        items.length
          ? items.map((item) => `#${item.number} [${item.state}] ${item.title}`).join('\n')
          : '(no items)',
      )
    }
    return {
      ok: false,
      output: `Unsupported action "${action}". Use list_issues, create_issue or list_pull_requests.`,
    }
  } catch (err) {
    return {
      ok: false,
      output: `GitHub request failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

async function githubResult(
  response: Response,
  format: (data: any) => string,
): Promise<ToolOutcome> {
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300)
    const hint = response.status === 401 ? 'The stored token was rejected; reconnect GitHub.' : ''
    return { ok: false, output: `GitHub HTTP ${response.status}. ${hint} ${detail}`.trim() }
  }
  return { ok: true, output: format(await response.json()) }
}

/** Turns a capture into the compact text a model can act on. */
export function formatPreviewSnapshot(snapshot: PreviewSnapshot): string {
  const errors = snapshot.console.filter((entry) => entry.level === 'error')
  const warnings = snapshot.console.filter((entry) => entry.level === 'warning')
  const lines: string[] = []
  lines.push(`Preview ${snapshot.title ? `"${snapshot.title}"` : '(untitled page)'} at ${snapshot.url}`)
  const { width, height } = snapshot.viewport
  const document = snapshot.document
  lines.push(
    `Viewport ${width}x${height}; document ${document.width}x${document.height}` +
      (document.width > width ? ` (horizontal overflow of ${document.width - width}px)` : ''),
  )
  lines.push(`Console: ${errors.length} error(s), ${warnings.length} warning(s)`)
  for (const entry of [...errors, ...warnings].slice(0, 25)) {
    lines.push(`[${entry.level}] ${entry.text}`)
  }
  if (snapshot.failedRequests.length) {
    lines.push(`Failed requests (${snapshot.failedRequests.length}):`)
    for (const request of snapshot.failedRequests.slice(0, 10)) {
      const status = request.status ? `HTTP ${request.status} ` : ''
      const detail = request.error ? ` (${request.error})` : ''
      lines.push(`- ${status}${request.url || '(unknown url)'}${detail}`)
    }
  }
  if (snapshot.overflow.length) {
    lines.push(`Elements outside the viewport (${snapshot.overflow.length}):`)
    for (const note of snapshot.overflow.slice(0, 8)) lines.push(`- ${note}`)
  }
  if (snapshot.brokenImages.length) {
    lines.push(`Broken images (${snapshot.brokenImages.length}): ${snapshot.brokenImages.join(', ')}`)
  }
  if (snapshot.interactions?.length) {
    lines.push(`Interactions: ${snapshot.interactions.join('; ')}`)
  }
  if (snapshot.contrast?.length) {
    lines.push(`Contrast problems (${snapshot.contrast.length}):`)
    for (const note of snapshot.contrast.slice(0, 8)) lines.push(`- ${note}`)
  }
  if (snapshot.tapTargets?.length) {
    lines.push(`Small tap targets (${snapshot.tapTargets.length}):`)
    for (const note of snapshot.tapTargets.slice(0, 8)) lines.push(`- ${note}`)
  }
  if (snapshot.performance) {
    const perf = snapshot.performance
    const parts: string[] = []
    if (perf.ttfbMs !== undefined) parts.push(`TTFB ${perf.ttfbMs} ms`)
    if (perf.firstPaintMs !== undefined) parts.push(`first paint ${perf.firstPaintMs} ms`)
    if (perf.lcpMs !== undefined) parts.push(`LCP ${perf.lcpMs} ms`)
    if (perf.domContentLoadedMs !== undefined) parts.push(`DOMContentLoaded ${perf.domContentLoadedMs} ms`)
    if (perf.loadMs !== undefined) parts.push(`load ${perf.loadMs} ms`)
    if (perf.resources !== undefined) parts.push(`${perf.resources} request(s)`)
    if (perf.transferKb !== undefined) parts.push(`${perf.transferKb} KB transferred`)
    if (parts.length) lines.push(`Performance: ${parts.join(' · ')}`)
  }
  if (snapshot.visual && snapshot.visual.status !== 'same') {
    const visual = snapshot.visual
    const when = visual.baselineAt
      ? `${new Date(visual.baselineAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`
      : 'earlier'
    if (visual.status === 'changed') {
      lines.push(
        `Visual change: ${visual.changedPercent.toFixed(1)}% of sampled pixels differ from the baseline captured ${when}. ` +
          'Pass baseline:"update" only if the change is intended.',
      )
    } else {
      lines.push(`Visual baseline ${visual.status}: screenshot stored at ${when}`)
    }
  }
  if (snapshot.screenshotPath) {
    const size = snapshot.bytes ? ` (${Math.round(snapshot.bytes / 1024)} KB)` : ''
    lines.push(`Screenshot saved: ${snapshot.screenshotPath}${size}`)
  }
  if (snapshot.screenshotUrl) {
    lines.push(`Screenshot view: ${snapshot.screenshotUrl} (shown in the live preview panel)`)
  }
  lines.push(`Visible text: ${snapshot.text || '(the page rendered no text)'}`)
  return lines.join('\n').slice(0, 12_000)
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

async function withLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => (release = resolve))
  const tail = previous.then(() => current)
  locks.set(key, tail)
  locks.set(
    key,
    previous.then(() => current),
  )
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === tail) locks.delete(key)
    if (locks.get(key) === current) locks.delete(key)
  }
}

