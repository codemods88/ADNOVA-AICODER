import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandRunner } from './runner'

/** The project's own check: the strongest script it declares. */
export interface VerifyPlan {
  command: string
  /** Script name, e.g. "typecheck". */
  label: string
}

export interface VerifyOutcome {
  plan: VerifyPlan
  ok: boolean
  exitCode: number
  output: string
}

const SCRIPT_ORDER = ['typecheck', 'test', 'build'] as const
const MAX_VERIFY_OUTPUT = 6000

/**
 * Picks one verification command from package.json. Typecheck is preferred
 * (fast feedback), then tests, then a build. Returns null when the project has
 * no such script, so verification is simply skipped.
 */
export function detectVerifyCommand(workspace: string): VerifyPlan | null {
  const packagePath = join(workspace, 'package.json')
  if (!existsSync(packagePath)) return null
  let scripts: Record<string, unknown>
  try {
    const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { scripts?: unknown }
    scripts = parsed.scripts && typeof parsed.scripts === 'object'
      ? (parsed.scripts as Record<string, unknown>)
      : {}
  } catch {
    return null
  }
  const script = SCRIPT_ORDER.find(
    (name) => typeof scripts[name] === 'string' && String(scripts[name]).trim().length > 0,
  )
  if (!script) return null
  return { command: `${packageManager(workspace)} run ${script}`, label: script }
}

function packageManager(workspace: string): string {
  if (existsSync(join(workspace, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(workspace, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(workspace, 'package-lock.json'))) return 'npm'
  return 'bun'
}

export async function runVerification(
  runner: CommandRunner,
  workspace: string,
  signal?: AbortSignal,
  timeoutMs = 180_000,
): Promise<VerifyOutcome | null> {
  const plan = detectVerifyCommand(workspace)
  if (!plan) return null
  const result = await runner.run(plan.command, {
    cwd: workspace,
    timeoutMs,
    signal,
    env: { CI: '1', TERM: 'dumb', NO_COLOR: '1', FORCE_COLOR: '0' },
  })
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n')
  const trimmed =
    output.length > MAX_VERIFY_OUTPUT
      ? `${output.slice(0, MAX_VERIFY_OUTPUT)}\n[output truncated]`
      : output
  return { plan, ok: result.exitCode === 0 && !result.timedOut, exitCode: result.exitCode, output: trimmed }
}
