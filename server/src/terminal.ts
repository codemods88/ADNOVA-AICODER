import { augmentPath, findBash, redactSecrets, scrubEnv } from '@adnova/core'
import type { WorkspaceManager } from './workspace'

interface TerminalSession {
  proc: ReturnType<typeof Bun.spawn>
  projectId: string
  startedAt: number
  closed: boolean
}

/**
 * Terminal sessions run a real shell inside the project workspace. Where
 * util-linux `script` is available we allocate a PTY so line editing and
 * colours work; otherwise we fall back to pipes.
 */
export class TerminalManager {
  private sessions = new Map<string, TerminalSession>()
  private maxSessions: number

  constructor(
    private workspaces: WorkspaceManager,
    options: {
      maxSessions?: number
      /** Decrypted per-project secrets, injected into the shell. */
      secrets?: (projectId: string) => Record<string, string>
    } = {},
  ) {
    this.maxSessions = options.maxSessions ?? 12
    this.secretEnv = options.secrets
  }

  private secretEnv?: (projectId: string) => Record<string, string>

  count(): number {
    return this.sessions.size
  }

  open(socketId: string, projectId: string, send: (data: string) => void, onExit: () => void): void {
    if (this.sessions.size >= this.maxSessions) {
      send(JSON.stringify({ type: 'error', message: 'Terminal limit reached. Close a session first.' }))
      return
    }
    const workspace = this.workspaces.rootFor(projectId)
    const injected = this.secretEnv?.(projectId) ?? {}
    const redactions = Object.values(injected)
    const bash = findBash()
    const shell =
      bash && Bun.which('script')
        ? ['script', '-qfc', bash, '/dev/null']
        : bash
          ? [bash, '-i']
          : process.platform === 'win32' && Bun.which('powershell.exe')
            ? ['powershell.exe', '-NoLogo', '-NoExit']
            : Bun.which('sh')
              ? ['sh', '-i']
              : null
    if (!shell) {
      send(JSON.stringify({ type: 'error', message: 'No interactive shell is available on this host.' }))
      onExit()
      return
    }
    let proc: TerminalSession['proc']
    try {
      proc = Bun.spawn(shell, {
        cwd: workspace.root,
        env: augmentPath({
          ...scrubEnv(process.env),
          ...injected,
          TERM: 'xterm-256color',
          PS1: '\\[\\e[36m\\]adnova\\[\\e[0m\\]:\\w$ ',
        }),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      })
    } catch (err) {
      send(
        JSON.stringify({
          type: 'error',
          message: `Could not start the terminal: ${err instanceof Error ? err.message : String(err)}`,
        }),
      )
      onExit()
      return
    }
    const session: TerminalSession = { proc, projectId, startedAt: Date.now(), closed: false }
    this.sessions.set(socketId, session)

    const stream = async (input: ReadableStream<Uint8Array> | null) => {
      if (!input) return
      const reader = input.getReader()
      const decoder = new TextDecoder()
      try {
        while (!session.closed) {
          const { done, value } = await reader.read()
          if (done) break
          const text = redactSecrets(decoder.decode(value, { stream: true }), redactions)
          send(JSON.stringify({ type: 'output', data: text }))
        }
      } catch {
        /* socket closed */
      } finally {
        reader.releaseLock()
      }
    }
    void stream(proc.stdout)
    void stream(proc.stderr)
    void proc.exited.then((code) => {
      if (!session.closed) {
        send(JSON.stringify({ type: 'exit', code }))
      }
      this.sessions.delete(socketId)
      onExit()
    })
    send(JSON.stringify({ type: 'ready', cwd: workspace.root }))
  }

  write(socketId: string, data: string): void {
    const session = this.sessions.get(socketId)
    if (!session) return
    try {
      session.proc.stdin?.write(data)
      session.proc.stdin?.flush?.()
    } catch {
      /* process gone */
    }
  }

  close(socketId: string): void {
    const session = this.sessions.get(socketId)
    if (!session) return
    session.closed = true
    try {
      session.proc.kill('SIGTERM')
    } catch {
      /* already gone */
    }
    this.sessions.delete(socketId)
  }

  closeAll(): void {
    for (const [id] of this.sessions) this.close(id)
  }
}
