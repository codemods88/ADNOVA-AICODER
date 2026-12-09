#!/usr/bin/env bun
/**
 * adnova — command line client for an AD NOVA AI CODER instance.
 *
 * The CLI speaks the same HTTP API as the web and desktop clients, so both
 * share one agent runtime, model gateway and permission model.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { findBash, findGit } from '@adnova/core'

interface CliConfig {
  url: string
  token?: string
}

const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'adnova')
const CONFIG_FILE = join(CONFIG_DIR, 'config.json')
const DEFAULT_URL = process.env.ADNOVA_URL ?? 'http://127.0.0.1:4310'

const colors = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
}

function loadConfig(): CliConfig {
  if (existsSync(CONFIG_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
      return { url: parsed.url ?? DEFAULT_URL, token: parsed.token }
    } catch {
      /* fall through */
    }
  }
  return { url: DEFAULT_URL, token: process.env.ADNOVA_TOKEN }
}

function saveConfig(config: CliConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 })
  try {
    chmodSync(CONFIG_FILE, 0o600)
  } catch {
    /* best effort */
  }
}

async function request<T>(
  config: CliConfig,
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
    ...(options.headers ?? {}),
  }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  let response: Response
  try {
    response = await fetch(`${config.url}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
  } catch (err) {
    throw new Error(
      `Could not reach ${config.url} (${err instanceof Error ? err.message : String(err)}). ` +
        'Start the server with "adnova serve" or check --url.',
    )
  }
  const text = await response.text()
  const data = text ? safeJson(text) : null
  if (!response.ok) {
    throw new Error(
      (data as { error?: string })?.error ?? `Request failed (${response.status})`,
    )
  }
  return data as T
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index >= 0) return process.argv[index + 1]
  const inline = process.argv.find((value) => value.startsWith(`--${name}=`))
  if (inline) return inline.slice(name.length + 3)
  return undefined
}

function positionals(): string[] {
  return process.argv.slice(3).filter((value) => !value.startsWith('--'))
}

function printHelp(): void {
  console.log(`
${colors.bold('AD NOVA AI CODER')} ${colors.dim('— adnova CLI')}

Usage:
  adnova <command> [options]

Commands:
  login       Store a server URL and API token
  logout      Remove stored credentials
  whoami      Show the authenticated account
  projects    List projects
  models      List configured models and provider health
  run         Start an agent run for a project (streams progress)
  chat        Same as run, but prints the final agent message only
  serve       Start the AD NOVA server locally
  doctor      Check the server, model providers, git and the local toolchain
  version     Print the version

Options:
  --url <url>        Server URL (default ${DEFAULT_URL})
  --token <token>    API token (or set ADNOVA_TOKEN)
  --model <id>       Model id for run/chat
  --project <id>     Project id (or pass it as the first argument)

Examples:
  adnova login --url http://127.0.0.1:4310 --token adnova_xxx
  adnova projects
  adnova run prj_123 "Add a health endpoint and run the tests"
`)
}

async function login(): Promise<void> {
  const config = loadConfig()
  const url = (arg('url') ?? config.url).replace(/\/+$/, '')
  let token = arg('token') ?? process.env.ADNOVA_TOKEN
  if (!token) {
    const email = arg('email')
    const password = arg('password')
    if (!email || !password) {
      console.error(
        colors.red('Provide --token, or --email and --password to exchange for a token.'),
      )
      console.error(
        colors.dim('Create a token in the web UI under Settings → API tokens.'),
      )
      process.exit(1)
    }
    const session = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ email, password }),
    })
    if (!session.ok) {
      const body = (await session.json().catch(() => ({}))) as { error?: string }
      console.error(colors.red(body.error ?? 'Login failed'))
      process.exit(1)
    }
    const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? ''
    const csrfResponse = await fetch(`${url}/api/auth/csrf`, { headers: { cookie } })
    const csrfCookie = csrfResponse.headers.get('set-cookie')?.split(';')[0] ?? ''
    const csrf = ((await csrfResponse.json()) as { csrfToken: string }).csrfToken
    const tokenResponse = await fetch(`${url}/api/auth/tokens`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${cookie}; ${csrfCookie}`,
        'x-adnova-csrf': csrf,
        origin: url,
      },
      body: JSON.stringify({ name: 'adnova CLI' }),
    })
    if (!tokenResponse.ok) {
      console.error(colors.red('Could not create a CLI token; create one in the web UI.'))
      process.exit(1)
    }
    token = ((await tokenResponse.json()) as { token: string }).token
  }
  saveConfig({ url, token })
  const me = await request<{ user: { email: string } }>({ url, token }, '/api/auth/me')
  console.log(colors.green(`Signed in as ${me.user.email} at ${url}`))
}

async function doctor(): Promise<void> {
  const config = loadConfig()
  const rows: Array<[string, boolean, string]> = []
  let healthy = true
  try {
    const health = await request<{ ok: boolean; version: string }>(config, '/api/health')
    rows.push(['AD NOVA server', health.ok, `${config.url} (v${health.version})`])
  } catch (err) {
    healthy = false
    rows.push(['AD NOVA server', false, err instanceof Error ? err.message : String(err)])
  }
  try {
    const data = await request<{
      providers: Array<{ id: string; label: string; models: Array<{ name: string }> }>
    }>(config, '/api/providers')
    for (const provider of data.providers) {
      let ok = false
      let detail = `${provider.models.length} model(s)`
      try {
        const test = await request<{ health: { ok: boolean; detail?: string } | null }>(
          config,
          `/api/providers/${provider.id}/test`,
          { method: 'POST', body: {} },
        )
        ok = Boolean(test.health?.ok)
        detail = test.health?.detail ?? detail
        if (!ok) healthy = false
      } catch (err) {
        detail = err instanceof Error ? err.message : String(err)
        healthy = false
      }
      rows.push([`Provider ${provider.id}`, ok, detail])
    }
  } catch (err) {
    rows.push(['Providers', false, err instanceof Error ? err.message : String(err)])
  }
  const git = findGit() ?? Bun.which('git')
  rows.push(['git', Boolean(git), git ?? 'not installed (git features disabled)'])
  const bash = findBash()
  rows.push(['bash', Boolean(bash), bash ?? 'not found — agent commands fall back to /bin/sh'])
  const rg = Bun.which('rg')
  rows.push(['ripgrep', Boolean(rg), rg ?? 'optional — search falls back to a JS walker'])
  rows.push(['bun', true, Bun.version])

  for (const [label, ok, detail] of rows) {
    console.log(`${ok ? colors.green('✔') : colors.yellow('•')} ${label.padEnd(18)} ${colors.dim(detail)}`)
  }
  if (!healthy) {
    console.log(
      colors.yellow(
        '\nSome checks failed. Local models need Ollama running with OLLAMA_HOST=0.0.0.0; see MODEL_PROVIDERS.md.',
      ),
    )
  }
}

async function listProjects(): Promise<void> {
  const config = loadConfig()
  const data = await request<{ projects: Array<{ id: string; name: string; updatedAt: number }> }>(
    config,
    '/api/projects',
  )
  if (!data.projects.length) {
    console.log('No projects yet. Create one in the web UI or the desktop app.')
    return
  }
  for (const project of data.projects) {
    console.log(`${colors.cyan(project.id)}  ${project.name}  ${colors.dim(new Date(project.updatedAt).toLocaleString())}`)
  }
}

async function listModels(): Promise<void> {
  const config = loadConfig()
  const data = await request<{
    models: Array<{ id: string; label: string; local: boolean; contextWindow: number }>
    defaultModel?: string
    spendLimitUsd: number
  }>(config, '/api/models')
  for (const model of data.models) {
    const marker = model.id === data.defaultModel ? colors.green('*') : ' '
    console.log(
      `${marker} ${model.id.padEnd(42)} ${model.local ? colors.green('local') : colors.yellow('paid')}  ${colors.dim(`${Math.round(model.contextWindow / 1000)}k ctx`)}`,
    )
  }
  console.log(
    colors.dim(
      `\nSpending limit: $${data.spendLimitUsd.toFixed(2)}. Paid models need a provider API key; a limit above 0 also authorises them and caps spend.`,
    ),
  )
}

async function startRun(onlyFinal: boolean): Promise<void> {
  const config = loadConfig()
  const projectId = arg('project') ?? positionals()[0]
  const task = arg('task') ?? positionals().slice(1).join(' ')
  if (!projectId || !task) {
    console.error(colors.red('Usage: adnova run <projectId> "task" [--model modelId]'))
    process.exit(1)
  }
  const started = await request<{ runId: string }>(config, `/api/projects/${projectId}/chat`, {
    method: 'POST',
    body: { message: task, model: arg('model') },
  })
  console.log(colors.dim(`Run ${started.runId} started. Streaming progress…\n`))

  const response = await fetch(`${config.url}/api/runs/${started.runId}/events`, {
    headers: {
      accept: 'text/event-stream',
      ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
    },
  })
  if (!response.ok || !response.body) {
    throw new Error(`Could not subscribe to run events (${response.status})`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let exitCode = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index: number
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      const line = frame.split('\n').find((l) => l.startsWith('data:'))
      if (!line) continue
      let event: any
      try {
        event = JSON.parse(line.slice(5).trim())
      } catch {
        continue
      }
      if (event.type === 'assistant_message' && onlyFinal) continue
      if (event.type === 'assistant_delta' && onlyFinal) continue
      if (event.type === 'tool_call') {
        console.log(`${colors.cyan('→')} ${event.name} ${colors.dim(JSON.stringify(event.args).slice(0, 160))}`)
      } else if (event.type === 'tool_result') {
        const first = String(event.output ?? '').split('\n')[0]?.slice(0, 160) ?? ''
        console.log(`  ${event.ok ? colors.green('✔') : colors.red('✖')} ${first}`)
      } else if (event.type === 'approval_required') {
        console.log(colors.yellow(`⏸ Approval required: ${event.reason}`))
        console.log(colors.dim('  Approve in the web UI (agent panel) to continue.'))
      } else if (event.type === 'question_required') {
        console.log(colors.yellow(`? The agent asks: ${event.question}`))
        if (Array.isArray(event.options) && event.options.length) {
          console.log(colors.dim(`  Options: ${event.options.join(' | ')}`))
        }
        console.log(colors.dim('  Answer in the web UI (agent panel) to continue.'))
      } else if (event.type === 'task_started') {
        console.log(colors.bold(`\n[${event.role}] ${event.title}`))
      } else if (event.type === 'run_finished') {
        console.log(
          `\n${event.status === 'success' ? colors.green('Run completed') : colors.red(`Run ${event.status}`)} — ${String(event.summary ?? '').slice(0, 400)}`,
        )
        if (event.status !== 'success') exitCode = 1
        return process.exit(exitCode)
      } else if (event.type === 'error') {
        console.error(colors.red(String(event.message)))
      } else if (event.type === 'assistant_message' && !onlyFinal) {
        console.log(`\n${event.text}`)
      } else if (event.type === 'assistant_delta' && !onlyFinal) {
        process.stdout.write(event.text)
      }
    }
  }
  process.exit(exitCode)
}

async function serve(): Promise<void> {
  const serverEntry = join(import.meta.dir, '..', '..', 'server', 'src', 'index.ts')
  if (!existsSync(serverEntry)) {
    console.error(colors.red('Server source not found next to the CLI. Run from the repository.'))
    process.exit(1)
  }
  console.log(colors.dim(`Starting AD NOVA server from ${serverEntry}`))
  const proc = Bun.spawn(['bun', serverEntry], {
    cwd: join(import.meta.dir, '..', '..'),
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'inherit',
  })
  process.exit(await proc.exited)
}

async function main(): Promise<void> {
  const command = process.argv[2]
  switch (command) {
    case 'login':
      return login()
    case 'logout':
      saveConfig({ url: arg('url') ?? loadConfig().url })
      console.log('Logged out. Token removed.')
      return
    case 'whoami': {
      const config = loadConfig()
      const me = await request<{ user: { email: string; name: string; role: string } }>(config, '/api/auth/me')
      console.log(`${me.user.name} <${me.user.email}> ${colors.dim(me.user.role)} @ ${config.url}`)
      return
    }
    case 'projects':
      return listProjects()
    case 'models':
      return listModels()
    case 'run':
      return startRun(false)
    case 'chat':
      return startRun(true)
    case 'serve':
      return serve()
    case 'doctor':
      return doctor()
    case 'version':
    case '--version':
    case '-v':
      console.log('AD NOVA AI CODER CLI 0.1.0')
      return
    case 'help':
    case '--help':
    case undefined:
      return printHelp()
    default:
      console.error(colors.red(`Unknown command "${command}"`))
      printHelp()
      process.exit(1)
  }
}

main().catch((err) => {
  console.error(colors.red(err instanceof Error ? err.message : String(err)))
  process.exit(1)
})
