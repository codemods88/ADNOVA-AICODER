import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandRunner } from './runner'

/** One project check, e.g. `bun run test`. */
export interface VerifyPlan {
  command: string
  /** Script name, e.g. "typecheck". */
  label: string
}

export interface VerifyCheck {
  plan: VerifyPlan
  ok: boolean
  exitCode: number
  output: string
}

export interface VerifyOutcome {
  checks: VerifyCheck[]
  /** True only when every check passed. */
  ok: boolean
  /** Combined per-check report for the model and the UI. */
  output: string
}

const SCRIPT_ORDER = ['typecheck', 'test', 'build'] as const
const MAX_CHECK_OUTPUT = 5000
const MAX_TOTAL_OUTPUT = 12_000

function scriptsOf(workspace: string): Record<string, unknown> {
  const packagePath = join(workspace, 'package.json')
  if (!existsSync(packagePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { scripts?: unknown }
    return parsed.scripts && typeof parsed.scripts === 'object'
      ? (parsed.scripts as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * Every check the project declares, strongest first: typecheck, then tests,
 * then a build. When the project has TypeScript configured but no typecheck
 * script, a direct `tsc --noEmit` check is synthesized so projects the agent
 * (or the user) created without scripts still get verified.
 */
export function detectVerifyCommands(workspace: string): VerifyPlan[] {
  const scripts = scriptsOf(workspace)
  const manager = packageManager(workspace)
  const plans: VerifyPlan[] = SCRIPT_ORDER.filter(
    (name) => {
      const script = String(scripts[name] ?? '').trim()
      if (!script.length) return false
      // Skip typecheck when there are no TypeScript/JavaScript files to check.
      // Otherwise `tsc --noEmit` fails with TS18003 ("No inputs were found").
      if (name === 'typecheck' && !hasSourceFiles(workspace)) return false
      return true
    },
  ).map((name) => ({ command: `${manager} run ${name}`, label: name }))
  if (!plans.some((plan) => plan.label === 'typecheck') && hasSourceFiles(workspace) && existsSync(join(workspace, 'tsconfig.json'))) {
    // The project never declared a typecheck script; run the compiler directly.
    plans.unshift({ command: typecheckCommand(manager), label: 'typecheck (tsc --noEmit)' })
  }
  return plans
}

/** Runs the project's TypeScript compiler without emitting anything. */
function typecheckCommand(manager: string): string {
  switch (manager) {
    case 'npm':
      return 'npx --no-install tsc --noEmit'
    case 'pnpm':
      return 'pnpm exec tsc --noEmit'
    case 'yarn':
      return 'yarn tsc --noEmit'
    default:
      return 'bun x tsc --noEmit'
  }
}

/** Returns true when the workspace contains any source files that a
 * typecheck would operate on (.ts, .tsx, .js, .jsx). */
function hasSourceFiles(workspace: string): boolean {
  const exts = ['.ts', '.tsx', '.js', '.jsx']
  return existsSync(join(workspace, 'package.json'))
    ? hasMatchingFile(workspace, exts)
    : false
}

function hasMatchingFile(dir: string, exts: string[]): boolean {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (hasMatchingFile(full, exts)) return true
      } else if (exts.some((ext) => entry.name.endsWith(ext))) {
        return true
      }
    }
  } catch {
    /* ignore unreadable directories */
  }
  return false
}
function packageManager(workspace: string): string {
  if (existsSync(join(workspace, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(workspace, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(workspace, 'package-lock.json'))) return 'npm'
  return 'bun'
}

/** The strongest single check, for callers that only need one command. */
export function detectVerifyCommand(workspace: string): VerifyPlan | null {
  return detectVerifyCommands(workspace)[0] ?? null
}

export function formatVerifyReport(checks: VerifyCheck[]): string {
  return checks
    .map((check) => {
      const status = check.ok ? 'passed' : `failed (exit ${check.exitCode})`
      return `${check.plan.label} (${check.plan.command}): ${status}${check.output ? `\n${check.output}` : ''}`
    })
    .join('\n\n')
    .slice(0, MAX_TOTAL_OUTPUT)
}

/**
 * Runs each declared check in order. Every check runs even when one fails, so
 * the report names all the broken checks at once. `onCheck` fires as each one
 * finishes, letting the caller stream progress.
 */
export async function runVerification(
  runner: CommandRunner,
  workspace: string,
  signal?: AbortSignal,
  timeoutMs = 180_000,
  onCheck?: (check: VerifyCheck) => void,
): Promise<VerifyOutcome | null> {
  const plans = detectVerifyCommands(workspace)
  if (!plans.length) return null
  const checks: VerifyCheck[] = []
  for (const plan of plans) {
    const result = await runner.run(plan.command, {
      cwd: workspace,
      timeoutMs,
      signal,
      env: { CI: '1', TERM: 'dumb', NO_COLOR: '1', FORCE_COLOR: '0' },
    })
    const raw = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n')
    const output =
      raw.length > MAX_CHECK_OUTPUT ? `${raw.slice(0, MAX_CHECK_OUTPUT)}\n[output truncated]` : raw
    const check: VerifyCheck = {
      plan,
      ok: result.exitCode === 0 && !result.timedOut,
      exitCode: result.exitCode,
      output,
    }
    checks.push(check)
    onCheck?.(check)
  }
  return { checks, ok: checks.every((check) => check.ok), output: formatVerifyReport(checks) }
}
