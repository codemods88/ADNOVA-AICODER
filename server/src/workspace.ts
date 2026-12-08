import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertNoSymlinkEscape, redactSecrets, resolveInside, scrubEnv } from '@adnova/core'
import type { CommandResult, RunCommandOptions } from '@adnova/core'

export interface Workspace {
  projectId: string
  root: string
}

const TEMPLATES: Record<string, Record<string, string>> = {
  empty: {
    'README.md': '# New AD NOVA project\n\nDescribe what you want to build and let the agent implement it.\n',
  },
  'static-site': {
    'index.html': `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AD NOVA site</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#0b1020;color:#e7ecff;display:grid;place-items:center;min-height:100vh}h1{font-size:2rem}</style>
</head>
<body><main><h1>It works.</h1><p>Edit index.html to begin.</p></main></body>
</html>
`,
  },
  'vite-react': {
    'package.json': JSON.stringify(
      {
        name: 'adnova-app',
        private: true,
        type: 'module',
        scripts: { dev: 'vite --host 0.0.0.0', build: 'vite build' },
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
        devDependencies: { vite: '^5.4.0', '@vitejs/plugin-react': '^4.3.0' },
      },
      null,
      2,
    ),
    'index.html': '<div id="root"></div><script type="module" src="/src/main.jsx"></script>\n',
    'src/main.jsx': `import React from 'react'
import { createRoot } from 'react-dom/client'
createRoot(document.getElementById('root')).render(<h1>Hello from AD NOVA</h1>)
`,
  },
  'node-api': {
    'package.json': JSON.stringify(
      {
        name: 'adnova-api',
        type: 'module',
        scripts: { dev: 'node server.js', start: 'node server.js' },
      },
      null,
      2,
    ),
    'server.js': `import { createServer } from 'node:http'
const port = Number(process.env.PORT ?? 3000)
createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, path: req.url }))
}).listen(port, '127.0.0.1', () => console.log('listening on ' + port))
`,
  },
}

/**
 * Owns per-project workspaces and executes commands inside them. Every path is
 * resolved through resolveInside so a project can never read outside its root.
 */
export class WorkspaceManager {
  constructor(
    private dataDir: string,
    private options: {
      sandboxMode: 'local' | 'docker'
      dockerImage?: string
      /** Decrypted per-project secrets, injected into every command. */
      secrets?: (projectId: string) => Record<string, string>
    } = {
      sandboxMode: 'local',
    },
  ) {}

  rootFor(projectId: string): Workspace {
    if (!/^prj_[a-zA-Z0-9]+$/.test(projectId)) {
      throw new Error('Invalid project id')
    }
    return { projectId, root: join(this.dataDir, 'workspaces', projectId) }
  }

  async ensureWorkspace(projectId: string, template = 'empty'): Promise<Workspace> {
    const workspace = this.rootFor(projectId)
    await mkdir(workspace.root, { recursive: true, mode: 0o750 })
    const entries = await readdir(workspace.root).catch(() => [])
    if (entries.length === 0) {
      const files = TEMPLATES[template] ?? TEMPLATES.empty
      for (const [path, content] of Object.entries(files)) {
        const target = join(workspace.root, path)
        await mkdir(join(target, '..'), { recursive: true })
        await writeFile(target, content, 'utf8')
      }
      await writeFile(join(workspace.root, '.adnova-template'), `${template}\n`, 'utf8')
    }
    return workspace
  }

  resolve(projectId: string, relative: string): string {
    const root = this.rootFor(projectId).root
    const resolved = resolveInside(root, relative || '.')
    assertNoSymlinkEscape(root, resolved)
    return resolved
  }

  /** Soft delete: move the workspace into the trash directory. */
  async trash(projectId: string): Promise<void> {
    const workspace = this.rootFor(projectId)
    if (!existsSync(workspace.root)) return
    const trashDir = join(this.dataDir, 'trash')
    await mkdir(trashDir, { recursive: true })
    await rename(workspace.root, join(trashDir, `${projectId}-${Date.now()}`))
  }

  async sizeOf(projectId: string): Promise<number> {
    let total = 0
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '.git') continue
          await walk(full)
        } else {
          total += (await stat(full)).size
        }
      }
    }
    await walk(this.rootFor(projectId).root).catch(() => undefined)
    return total
  }

  /**
   * Executes a command in the workspace. Local mode uses prlimit where
   * available to cap address space, CPU and process count. Docker mode is
   * provided for multi-tenant deployments and must be enabled explicitly.
   */
  async runCommand(projectId: string, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
    const workspace = this.rootFor(projectId)
    const started = Date.now()
    const timeoutMs = Math.min(options.timeoutMs ?? 120_000, 600_000)
    const injected = this.options.secrets?.(projectId) ?? {}
    const redactions = Object.values(injected)
    const env = {
      ...scrubEnv(process.env),
      ...injected,
      ...(options.env ?? {}),
    }

    if (this.options.sandboxMode === 'docker') {
      const image = this.options.dockerImage ?? 'node:22-bookworm-slim'
      const dockerArgs = [
        'run',
        '--rm',
        '--network',
        'none',
        '--memory',
        '1g',
        '--cpus',
        '1',
        '--pids-limit',
        '256',
        '-v',
        `${workspace.root}:/workspace`,
        '-w',
        '/workspace',
        '-e',
        `PORT=${env.PORT ?? ''}`,
        ...Object.entries(injected).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
        image,
        'bash',
        '-lc',
        command,
      ]
      return this.spawnAndCollect(
        ['docker', ...dockerArgs],
        workspace.root,
        timeoutMs,
        {},
        started,
        options.signal,
        redactions,
      )
    }

    const limit = Bun.which('prlimit')
    const argv = limit
      ? [
          limit,
          '--as=2147483648',
          '--nproc=512',
          '--cpu=600',
          'bash',
          '-lc',
          command,
        ]
      : ['bash', '-lc', command]
    return this.spawnAndCollect(argv, workspace.root, timeoutMs, env, started, options.signal, redactions)
  }

  private async spawnAndCollect(
    argv: string[],
    cwd: string,
    timeoutMs: number,
    env: Record<string, string>,
    started: number,
    signal?: AbortSignal,
    redactions: string[] = [],
  ): Promise<CommandResult> {
    const proc = Bun.spawn(argv, {
      cwd,
      env: env as Record<string, string>,
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill('SIGKILL')
    }, timeoutMs)
    const onAbort = () => proc.kill('SIGKILL')
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      const cap = (text: string) => (text.length > 512_000 ? `${text.slice(0, 512_000)}\n[truncated]` : text)
      // Secret values never leave the workspace in command output.
      return {
        exitCode: timedOut ? 124 : exitCode,
        stdout: cap(redactSecrets(stdout, redactions)),
        stderr: cap(redactSecrets(stderr, redactions)),
        durationMs: Date.now() - started,
        timedOut,
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

export function listTemplates(): Array<{ id: string; files: number }> {
  return Object.entries(TEMPLATES).map(([id, files]) => ({ id, files: Object.keys(files).length }))
}
