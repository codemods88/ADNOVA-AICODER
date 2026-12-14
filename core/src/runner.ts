/** Local, non-containerised command runner used by the CLI, desktop and tests. */

import { augmentPath, shellArgs } from './shell'

export interface CommandResult {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
  /** True when the process died from an out-of-memory condition. */
  oom: boolean
}

export interface RunCommandOptions {
  cwd?: string
  timeoutMs?: number
  env?: Record<string, string>
  signal?: AbortSignal
  stdin?: string
  /** Hard caps to keep a runaway build from taking the host down. */
  maxOutputBytes?: number
}

export interface CommandRunner {
  run(command: string, options?: RunCommandOptions): Promise<CommandResult>
}

export const DEFAULT_TIMEOUT_MS = 120_000
const MAX_OUTPUT = 512 * 1024
/** Cap Node.js heap to avoid OOM on small instances (default 4GB). */
export const DEFAULT_NODE_MAX_OLD_SPACE_MB = 2048

export class LocalCommandRunner implements CommandRunner {
  constructor(private defaults: { cwd: string; env?: Record<string, string> }) {}

  async run(command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
    const started = Date.now()
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const cwd = options.cwd ?? this.defaults.cwd
    const env = augmentPath({
      ...(this.defaults.env ?? {}),
      ...(options.env ?? {}),
      // Cap Node.js heap to avoid OOM on small instances.
      NODE_OPTIONS: `--max-old-space-size=${DEFAULT_NODE_MAX_OLD_SPACE_MB}`,
    })
    const proc = Bun.spawn(shellArgs(command), {
      cwd,
      env,
      stdin: options.stdin ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (options.stdin && proc.stdin) {
      proc.stdin.write(options.stdin)
      proc.stdin.end()
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill('SIGKILL')
    }, timeoutMs)
    const abortHandler = () => proc.kill('SIGKILL')
    options.signal?.addEventListener('abort', abortHandler, { once: true })
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        readLimited(proc.stdout, options.maxOutputBytes ?? MAX_OUTPUT),
        readLimited(proc.stderr, options.maxOutputBytes ?? MAX_OUTPUT),
        proc.exited,
      ])
      return {
        exitCode: timedOut ? 124 : exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - started,
        timedOut,
        // Detect out-of-memory crashes so the agent reports them clearly
        // instead of a cryptic exit code.
        oom:
          exitCode !== 0 &&
          /out of memory|Cannot allocate Wasm memory|Allocation failed/i.test(stderr),
      }
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abortHandler)
    }
  }
}

async function readLimited(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<string> {
  if (!stream) return ''
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  let bytes = 0
  try {
    while (bytes < limit) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      out += decoder.decode(value, { stream: true })
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* stream already closed */
    }
    reader.releaseLock()
  }
  if (bytes >= limit) out += '\n[output truncated by AD NOVA]'
  return out
}
