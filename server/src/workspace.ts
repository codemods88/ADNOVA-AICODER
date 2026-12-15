import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_NODE_MAX_OLD_SPACE_MB,
  assertNoSymlinkEscape,
  augmentPath,
  redactSecrets,
  resolveInside,
  scrubEnv,
  shellArgs,
} from '@adnova/core'
import type { CommandResult, RunCommandOptions } from '@adnova/core'

export interface Workspace {
  projectId: string
  root: string
}

const TEMPLATES: Record<string, Record<string, string>> = {
  empty: {
    'README.md': '# New AD NOVA project\n\nDescribe what you want to build and let the agent implement it.\n',
    'index.html': `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AD NOVA</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#0b1020;color:#e7ecff;display:grid;place-items:center;min-height:100vh}h1{font-size:2rem}</style>
</head>
<body><main><h1>It works.</h1><p>Your AD NOVA project is running. Edit index.html or add files to build your project.</p></main></body>
</html>
`,
    'package.json': JSON.stringify(
      {
        name: 'adnova-project',
        type: 'module',
        version: '0.1.0',
        private: true,
        scripts: { typecheck: 'bunx tsc --noEmit' },
      },
      null,
      2,
    ),
    'tsconfig.json': JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          allowImportingTsExtensions: true,
          strict: true,
          esModuleInterop: true,
          skipLibCheck: true,
          forceConsistentCasingInFileNames: true,
        },
        include: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
        exclude: ['node_modules', 'dist', '.git'],
      },
      null,
      2,
    ),
    'shims.d.ts': `declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}

declare module '*.js' {
  const content: any
  export default content
}

declare module '*.css' {
  const content: any
  export default content
}
`,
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
        version: '0.1.0',
        scripts: { typecheck: 'bunx tsc --noEmit' },
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
        devDependencies: { vite: '^5.4.0', '@vitejs/plugin-react': '^4.3.0' },
      },
      null,
      2,
    ),
    'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>AD NOVA React App</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>
`,
    'src/main.jsx': `import React from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <h1>Hello from AD NOVA</h1>
    <p>Edit src/main.jsx to begin building your React app.</p>
  </React.StrictMode>,
)
`,
    'src/index.css': `body {
  font-family: system-ui, sans-serif;
  margin: 0;
  background: #0b1020;
  color: #e7ecff;
  display: grid;
  place-items: center;
  min-height: 100vh;
}
h1 { font-size: 2rem; }
p { opacity: 0.8; }
`,
    'shims.d.ts': `declare module '*.css' {
  const content: any
  export default content
}

declare module '*.jsx' {
  const content: any
  export default content
}
`,
  },
  'node-api': {
    'package.json': JSON.stringify(
      {
        name: 'adnova-api',
        type: 'module',
        version: '0.1.0',
        private: true,
        scripts: { dev: 'bun server.js', start: 'bun server.js', typecheck: 'bunx tsc --noEmit' },
      },
      null,
      2,
    ),
    'server.js': `import { createServer } from 'node:http'

const port = Number(process.env.PORT ?? 3000)

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  res.setHeader('content-type', 'application/json')
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
  res.setHeader('access-control-allow-headers', 'content-type')

  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  if (url.pathname === '/api/health') {
    res.writeHead(200)
    res.end(JSON.stringify({ ok: true, service: 'adnova-api', time: new Date().toISOString() }))
    return
  }

  if (url.pathname === '/') {
    res.writeHead(200)
    res.end(JSON.stringify({ ok: true, service: 'adnova-api', endpoints: ['/api/health'] }))
    return
  }

  res.writeHead(404)
  res.end(JSON.stringify({ ok: false, error: 'not found' }))
}).listen(port, '0.0.0.0', () => {
  console.log(\`AD NOVA API server listening on http://0.0.0.0:\${port}\`)
})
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
   * Auto-fixes common project configuration problems before an agent run starts.
   * This ensures both new and existing (imported/uploaded) projects work
   * without manual intervention:
   *   - Adds shims.d.ts for Vue/JS/CSS type declarations when missing.
   *   - Adds allowImportingTsExtensions to tsconfig.json when missing.
   *   - Auto-corrects dev script paths referencing missing files.
   */
  async prepareWorkspaceForRun(projectId: string): Promise<string[]> {
    const workspace = this.rootFor(projectId)
    const fixes: string[] = []

    // --- Fix 1: Add shims.d.ts for Vue/JS/CSS type declarations when missing ---
    const frontendSrc = join(workspace.root, 'frontend', 'src')
    const shimsPath = join(frontendSrc, 'shims.d.ts')
    const hasVueOrJs = existsSync(join(frontendSrc, 'App.vue'))
      || existsSync(join(frontendSrc, 'main.ts'))
      || existsSync(join(frontendSrc, 'main.jsx'))
      || existsSync(join(frontendSrc, 'App.tsx'))
      || existsSync(join(frontendSrc, 'App.js'))
    if (hasVueOrJs && !existsSync(shimsPath)) {
      await writeFile(
        shimsPath,
        `declare module '*.vue' {\n  import type { DefineComponent } from 'vue'\n  const component: DefineComponent<{}, {}, any>\n  export default component\n}\n\ndeclare module '*.js' {\n  const content: any\n  export default content\n}\n\ndeclare module '*.css' {\n  const content: any\n  export default content\n}\n\ndeclare module '*.jsx' {\n  const content: any\n  export default content\n}\n`,
        'utf8',
      )
      fixes.push('Added frontend/src/shims.d.ts for Vue/JS/CSS type declarations')
    }

    // --- Fix 2: Add allowImportingTsExtensions to tsconfig.json when missing ---
    const tsconfigPath = join(workspace.root, 'tsconfig.json')
    if (existsSync(tsconfigPath)) {
      try {
        const tsconfig = JSON.parse(await readFile(tsconfigPath, 'utf8'))
        const co = tsconfig.compilerOptions ?? {}
        if (!co.allowImportingTsExtensions) {
          co.allowImportingTsExtensions = true
          tsconfig.compilerOptions = co
          await writeFile(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n', 'utf8')
          fixes.push('Added allowImportingTsExtensions to tsconfig.json')
        }
      } catch {
        /* malformed tsconfig.json — skip */
      }
    }

    // --- Fix 3: Auto-correct dev script paths referencing missing files ---
    const pkgPath = join(workspace.root, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
        const scripts = pkg.scripts ?? {}
        let changed = false
        for (const [name, script] of Object.entries(scripts)) {
          if (typeof script !== 'string') continue
          let cmd = String(script)
          const FILE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue)$/i
          let currentDir = workspace.root
          const tokens = cmd.split(/(?:&&|\|\||&|\||;|\s)+/)
          let i = 0
          while (i < tokens.length) {
            const token = tokens[i]!.trim().replace(/^["']|["']$/g, '')
            if (!token || token.startsWith('-') || token.startsWith('$') || token.includes('*')) {
              i++
              continue
            }
            // Track directory changes so file references after `cd <dir>` resolve
            // against the new working directory (e.g. `cd frontend && vite`).
            if (token === 'cd' && i + 1 < tokens.length) {
              const next = tokens[i + 1]!.trim().replace(/^["']|["']$/g, '')
              if (next && !next.startsWith('-')) {
                currentDir = join(currentDir, next)
                i += 2 // skip `cd` and the directory argument
                continue
              }
            }
            // Skip HTML files — they are not runnable scripts for `bun run`.
            // `bun run index.html` is invalid; index.html is served by the dev server.
            if (/\.html?$/i.test(token)) {
              i++
              continue
            }
            if (!FILE_EXT.test(token)) {
              i++
              continue
            }
            if (token.includes(':') || /^https?:/.test(token)) {
              i++
              continue
            }
            if (token.startsWith('node_modules/')) {
              i++
              continue
            }
            const tokenPath = join(currentDir, token)
            if (!existsSync(tokenPath)) {
              // Try inserting src/ before the final segment:
              // server/index.ts → server/src/index.ts
              const parts = token.split('/')
              let corrected = false
              if (parts.length >= 2) {
                const candidate = [...parts.slice(0, -1), 'src', parts[parts.length - 1]].join('/')
                if (existsSync(join(currentDir, candidate))) {
                  pkg.scripts![name] = script.split(token).join(candidate)
                  changed = true
                  fixes.push(`Auto-corrected ${name} script: ${token} → ${candidate}`)
                  corrected = true
                }
              }
              // Try removing src/ segment:
              // server/src/index.ts → server/index.ts
              if (!corrected && parts.length >= 3 && parts[parts.length - 2] === 'src') {
                const candidate = [...parts.slice(0, -2), parts[parts.length - 1]].join('/')
                if (existsSync(join(currentDir, candidate))) {
                  pkg.scripts![name] = script.split(token).join(candidate)
                  changed = true
                  fixes.push(`Auto-corrected ${name} script: ${token} → ${candidate}`)
                }
              }
            }
            i++
          }
        }
        if (changed) {
          await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        }
      } catch {
        /* malformed package.json — skip */
      }
    }

    // --- Fix 4: Auto-fix invalid semver versions in package.json ---
    // e.g. chart.js@4 → chart.js@^4, vue-chartjs@5 → vue-chartjs@^5
    // Bare version numbers like "4" or "5" are not valid semver.
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
        let pkgChanged = false
        const fixVersion = (v: string): string => {
          // Already valid semver (has dots or starts with ^, ~, >=, etc.)
          if (/^[\d^>=<*v]+.*\d+\.\d+\.\d+/.test(v)) return v
          // Bare number like "4" or "5" → "^4" or "^5"
          if (/^\d+$/.test(v)) return `^${v}`
          // Number with minor like "4.5" → "^4.5"
          if (/^\d+\.\d+$/.test(v)) return `^${v}`
          return v
        }
        for (const section of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
          const deps = pkg[section] as Record<string, string> | undefined
          if (!deps) continue
          for (const [name, version] of Object.entries(deps)) {
            const fixed = fixVersion(version)
            if (fixed !== version) {
              pkg[section]![name] = fixed
              pkgChanged = true
              fixes.push(`Auto-fixed ${section}.${name}: "${version}" → "${fixed}"`)
            }
          }
        }
        if (pkgChanged) {
          await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        }
      } catch {
        /* malformed package.json — skip */
      }
    }

    // --- Fix 5: Auto-add missing @types/* packages for common node modules ---
    // When the project references bcrypt, express, cors, etc. but lacks type declarations,
    // add the corresponding @types/* package to devDependencies.
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
        const typeDeps: Record<string, string> = {
          bcrypt: '@types/bcrypt',
          cors: '@types/cors',
          express: '@types/express',
          jsonwebtoken: '@types/jsonwebtoken',
          multer: '@types/multer',
          nodemailer: '@types/nodemailer',
          uuid: '@types/uuid',
          pdfmake: '@types/pdfmake',
          docx: '@types/docx',
        }
        let pkgChanged = false
        for (const [dep, typeDep] of Object.entries(typeDeps)) {
          if (deps[dep] && !deps[typeDep]) {
            if (!pkg.devDependencies) pkg.devDependencies = {}
            pkg.devDependencies[typeDep] = '^0.0.0' // will be resolved by bun install
            pkgChanged = true
            fixes.push(`Auto-added ${typeDep} to devDependencies (missing types for ${dep})`)
          }
        }
        if (pkgChanged) {
          await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        }
      } catch {
        /* malformed package.json — skip */
      }
    }

    // --- Fix 6: Auto-install node_modules when missing ---
    // Without node_modules, nothing works: bun run, bunx tsc, etc. all fail.
    const nodeModulesPath = join(workspace.root, 'node_modules')
    const packageJsonPath = join(workspace.root, 'package.json')
    if (existsSync(packageJsonPath) && !existsSync(join(nodeModulesPath, '.package-lock.json'))) {
      const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8'))
      let installAttempts = 0
      const maxInstallAttempts = 3
      let installOk = false
      let pkgChanged = false

      while (installAttempts < maxInstallAttempts && !installOk) {
        installAttempts++
        const proc = Bun.spawn(['bun', 'install'], { cwd: workspace.root, stdout: 'pipe', stderr: 'pipe' })
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])

        if (exitCode === 0) {
          fixes.push('Installed node_modules with bun install')
          installOk = true
        } else {
          const stderrText = stderr || stdout || ''
          // Parse E404 errors to find packages with bad version specs
          const badPackages: string[] = []
          const e404Regex = /No match found for version ([^\s]+)/g
          let match
          while ((match = e404Regex.exec(stderrText)) !== null) {
            badPackages.push(match[1])
          }

          if (badPackages.length > 0) {
            // Fix each bad package version to * (latest)
            for (const section of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
              const deps = pkg[section] as Record<string, string> | undefined
              if (!deps) continue
              for (const [name, version] of Object.entries(deps)) {
                if (badPackages.includes(`${name}@${version}`) || badPackages.includes(name)) {
                  pkg[section]![name] = '*'
                  pkgChanged = true
                  fixes.push(`Auto-fixed ${section}.${name}: "${version}" → "*"`)
                }
              }
            }
            if (pkgChanged) {
              await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
            }
            continue // Retry bun install with fixed package.json
          }

          // If no bad packages found, report the error
          fixes.push(`bun install failed: ${stderrText.slice(0, 200)}`)
          break
        }
      }
      if (!installOk) {
        fixes.push('bun install failed after retries — check package.json versions')
      }
    }

    return fixes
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
    const env = augmentPath({
      ...scrubEnv(process.env),
      ...injected,
      ...(options.env ?? {}),
      // Cap Node.js heap to avoid OOM on small instances.
      NODE_OPTIONS: `--max-old-space-size=${DEFAULT_NODE_MAX_OLD_SPACE_MB}`,
    })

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
      ? [limit, '--as=2147483648', '--nproc=512', '--cpu=600', ...shellArgs(command)]
      : shellArgs(command)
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
        oom: /out of memory|Cannot allocate Wasm memory|Allocation failed/i.test(stderr),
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
