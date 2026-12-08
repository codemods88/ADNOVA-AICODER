/**
 * Seeds a local AD NOVA instance with a demo account and project so the UI can
 * be inspected without a model provider. Run against a live server:
 *
 *   ADNOVA_URL=http://127.0.0.1:3000 bun run scripts/demo-seed.ts
 */
const BASE = (process.env.ADNOVA_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
const EMAIL = process.env.DEMO_EMAIL ?? 'demo@adnova.local'
const PASSWORD = process.env.DEMO_PASSWORD ?? 'adnovademo123'

const jar = new Map<string, string>()
let csrf = ''

function cookieHeader(): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

function absorb(response: Response): void {
  for (const raw of response.headers.getSetCookie?.() ?? []) {
    const [pair] = raw.split(';')
    const [name, value] = pair.split('=')
    if (name && value !== undefined) jar.set(name.trim(), value.trim())
  }
}

async function req<T>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = { origin: BASE, accept: 'application/json' }
  const cookies = cookieHeader()
  if (cookies) headers.cookie = cookies
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (method !== 'GET' && csrf) headers['x-adnova-csrf'] = csrf
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  absorb(response)
  const text = await response.text()
  const data = text ? JSON.parse(text) : null
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text.slice(0, 300)}`)
  return data as T
}

const LANDING = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Nova Storefront</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
    background: radial-gradient(1200px 600px at 20% -10%, #123056, transparent 60%), #070b14; color:#e8eeff; }
  header { display:flex; align-items:center; gap:12px; padding:22px 32px; border-bottom:1px solid #1d2b44; }
  .dot { width:12px;height:12px;border-radius:4px;background:linear-gradient(135deg,#4fd1ff,#9b8cff); }
  nav { margin-left:auto; display:flex; gap:22px; font-size:14px; color:#a9b8d6; }
  main { padding:72px 32px; max-width:1080px; margin:0 auto; }
  h1 { font-size: clamp(32px, 6vw, 56px); line-height:1.05; letter-spacing:-0.03em; margin:0 0 18px; }
  h1 span { background:linear-gradient(135deg,#4fd1ff,#9b8cff); -webkit-background-clip:text; background-clip:text; color:transparent; }
  p { color:#a9b8d6; font-size:18px; max-width:60ch; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:16px; margin-top:40px; }
  .card { background:#0d1524; border:1px solid #1d2b44; border-radius:16px; padding:22px; }
  .card h3 { margin:0 0 8px; font-size:16px; }
  .card p { font-size:14px; margin:0; }
  .cta { display:inline-flex; gap:10px; margin-top:34px; }
  button { border:0; border-radius:10px; padding:12px 20px; font-weight:600; cursor:pointer; }
  .primary { background:linear-gradient(180deg,#4fd1ff,#12b4ec); color:#04121c; }
  .ghost { background:transparent; border:1px solid #2a3d5e; color:#e8eeff; }
  footer { padding:26px 32px; border-top:1px solid #1d2b44; color:#66748c; font-size:13px; }
</style>
</head>
<body>
<header><div class="dot"></div><strong>NOVA</strong><nav><span>Shop</span><span>New in</span><span>Journal</span></nav></header>
<main>
  <h1>Built in minutes with <span>AD NOVA AI CODER</span></h1>
  <p>This page is being served by the project's own static preview server and embedded in the IDE.
     The agent can edit it while you watch the result update.</p>
  <div class="grid">
    <div class="card"><h3>Plan</h3><p>The manager agent breaks the request into specialist subtasks.</p></div>
    <div class="card"><h3>Build</h3><p>Agents edit real files and run real commands in an isolated workspace.</p></div>
    <div class="card"><h3>Verify</h3><p>Builds and tests run in the terminal; failures go to the problems panel.</p></div>
  </div>
  <div class="cta"><button class="primary">Preview this app</button><button class="ghost">Read the docs</button></div>
</main>
<footer>AD NOVA AI CODER · self-hosted · local-first inference</footer>
</body>
</html>
`

async function main() {
  const csrfResponse = await req<{ csrfToken: string }>('/api/auth/csrf')
  csrf = csrfResponse.csrfToken

  let loggedIn = false
  try {
    await req('/api/auth/login', { method: 'POST', body: { email: EMAIL, password: PASSWORD } })
    loggedIn = true
    console.log('Signed in with the existing demo account')
  } catch {
    loggedIn = false
  }
  if (!loggedIn) {
    await req('/api/auth/register', {
      method: 'POST',
      body: { email: EMAIL, password: PASSWORD, name: 'Demo Engineer' },
    })
    console.log(`Created demo account ${EMAIL} / ${PASSWORD}`)
  }

  const existing = await req<{ projects: Array<{ id: string; name: string }> }>('/api/projects')
  let projectId = existing.projects.find((p) => p.name === 'Nova Storefront')?.id
  if (!projectId) {
    const created = await req<{ project: { id: string } }>('/api/projects', {
      method: 'POST',
      body: {
        name: 'Nova Storefront',
        description: 'Marketing site used to demonstrate the live preview',
        template: 'static-site',
      },
    })
    projectId = created.project.id
    console.log(`Created project ${projectId}`)
  }

  const file = await req<{ mtime: number }>(
    `/api/projects/${projectId}/file?path=index.html`,
  ).catch(() => null)
  await req(`/api/projects/${projectId}/file`, {
    method: 'PUT',
    body: { path: 'index.html', content: LANDING, expectedMtime: file?.mtime },
  })
  await req(`/api/projects/${projectId}/file`, {
    method: 'PUT',
    body: {
      path: 'README.md',
      content:
        '# Nova Storefront\n\nDemo project for AD NOVA AI CODER.\n\n' +
        'Ask the agent to change the hero copy, add a section or start the preview.\n',
    },
  }).catch(() => undefined)

  await req(`/api/projects/${projectId}/preview/start`, { method: 'POST', body: {} })
  console.log('Preview started')

  const chat = await req<{ runId: string }>(`/api/projects/${projectId}/chat`, {
    method: 'POST',
    body: {
      message:
        'Review the landing page structure and suggest one concrete improvement to the hero section.',
    },
  })
  console.log(`Started demo agent run ${chat.runId}`)
  console.log(`\nOpen ${BASE} and sign in as ${EMAIL} / ${PASSWORD}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
