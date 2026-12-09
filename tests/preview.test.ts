import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  detectPortFromLine,
  injectWebSocketShim,
  rewriteAbsoluteUrls,
  stripAnsi,
} from '../server/src/preview'

/**
 * Exercises the dev-server preview path (not the static one): a project whose
 * package.json has a `dev` script is started on an allocated port, the server
 * waits for readiness, and the authenticated proxy forwards requests to it.
 *
 * Two shapes are covered:
 *  - a plain Node server that honours PORT
 *  - a Vite-style server that ignores PORT and prints the port it chose
 */

const PORT = 4800 + Math.floor(Math.random() * 300)
const BASE = `http://127.0.0.1:${PORT}`
let dataDir = ''
let serverProc: ReturnType<typeof Bun.spawn> | null = null
let serverLog = ''

class Client {
  cookies = new Map<string, string>()
  csrf = ''

  async request(path: string, options: { method?: string; body?: unknown } = {}) {
    const method = options.method ?? 'GET'
    const headers: Record<string, string> = { origin: BASE, accept: 'application/json' }
    const cookieHeader = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    if (cookieHeader) headers.cookie = cookieHeader
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (method !== 'GET' && this.csrf) headers['x-adnova-csrf'] = this.csrf
    const response = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(';')
      const [name, value] = pair.split('=')
      if (name && value !== undefined) this.cookies.set(name.trim(), value.trim())
    }
    const text = await response.text()
    let json: any = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = text
    }
    return { status: response.status, body: json, text }
  }

  async bootstrap() {
    const csrfResponse = await this.request('/api/auth/csrf')
    this.csrf = csrfResponse.body.csrfToken
    return this
  }
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
  const port = server.port ?? 0
  server.stop(true)
  return port
}

async function newProject(client: Client, name: string): Promise<string> {
  const created = await client.request('/api/projects', {
    method: 'POST',
    body: { name, template: 'empty' },
  })
  expect(created.status).toBe(201)
  return created.body.project.id
}

async function writeFile(client: Client, projectId: string, path: string, content: string) {
  const response = await client.request(`/api/projects/${projectId}/file`, {
    method: 'PUT',
    body: { path, content },
  })
  expect(response.status).toBe(200)
}

async function newHmrProject(client: Client, name: string): Promise<string> {
  const projectId = await newProject(client, name)
  await writeFile(
    client,
    projectId,
    'package.json',
    JSON.stringify({ name: 'hmr-app', scripts: { dev: 'bun hmr.js' } }, null, 2),
  )
  await writeFile(
    client,
    projectId,
    'hmr.js',
    `const port = Number(process.env.PORT)
const server = Bun.serve({
  port,
  hostname: '127.0.0.1',
  fetch(req, srv) {
    if (srv.upgrade(req)) return
    return new Response('<html><head></head><body><div id="app">hmr</div></body></html>', {
      headers: { 'content-type': 'text/html' },
    })
  },
  websocket: {
    message(ws, message) {
      ws.send('hmr:' + message)
    },
  },
})
console.log('listening on http://127.0.0.1:' + server.port)
`,
  )
  return projectId
}

async function login(client: Client): Promise<Client> {
  const response = await client.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'preview@example.com', password: 'password1234' },
  })
  expect(response.status).toBe(200)
  return client
}

async function socketReply(url: string, message: string, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const timer = setTimeout(() => reject(new Error('no reply from the dev server socket')), timeoutMs)
    socket.addEventListener('open', () => socket.send(message))
    socket.addEventListener('message', (event) => {
      clearTimeout(timer)
      socket.close()
      resolve(String(event.data))
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('websocket error before a reply arrived'))
    })
  })
}

async function socketOutcome(
  url: string,
  timeoutMs = 5_000,
): Promise<'opened' | 'rejected' | 'closed' | 'timeout'> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url)
    let settled = false
    const finish = (outcome: 'opened' | 'rejected' | 'closed' | 'timeout') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        /* already closed */
      }
      resolve(outcome)
    }
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    socket.addEventListener('open', () => finish('opened'))
    socket.addEventListener('error', () => finish('rejected'))
    socket.addEventListener('close', () => finish('closed'))
  })
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'adnova-preview-'))
  serverProc = Bun.spawn([process.execPath, 'server/src/index.ts'], {
    cwd: join(import.meta.dir, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      ADNOVA_DATA_DIR: dataDir,
      ADNOVA_MOCK_PROVIDER: '1',
      ADNOVA_ALLOW_REGISTRATION: '1',
      ADNOVA_PUBLIC_URL: BASE,
      NODE_ENV: 'test',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  for (const stream of [serverProc.stdout, serverProc.stderr]) {
    void (async () => {
      const reader = (stream as ReadableStream<Uint8Array>).getReader()
      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        serverLog += decoder.decode(value, { stream: true })
      }
    })()
  }
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return
    } catch {
      /* not up yet */
    }
    await Bun.sleep(250)
  }
  throw new Error(`Server did not start.\n${serverLog}`)
}, 40_000)

afterAll(async () => {
  serverProc?.kill('SIGTERM')
  await Bun.sleep(300)
  await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
})

describe('port detection from dev-server output', () => {
  test('reads the port Vite and Next announce', () => {
    expect(detectPortFromLine('  ➜  Local:   http://localhost:5173/')).toBe(5173)
    expect(detectPortFromLine('  ready - started server on 0.0.0.0:3000, url: http://localhost:3000')).toBe(3000)
    expect(detectPortFromLine('Server listening at http://127.0.0.1:8081')).toBe(8081)
    expect(detectPortFromLine('listening on :4321')).toBeNull()
    expect(detectPortFromLine('  Network: http://192.168.1.10:5173/')).toBeNull()
    expect(detectPortFromLine('compiled successfully')).toBeNull()
  })

  test('rewrites root-absolute asset URLs into the preview prefix', () => {
    const prefix = '/api/projects/prj_1/preview/'
    const html =
      '<script type="module" src="/@vite/client"></script><link href="/style.css" rel="stylesheet"><a href="//example.com">x</a>'
    const out = rewriteAbsoluteUrls(html, prefix)
    expect(out).toContain(`src="${prefix}@vite/client"`)
    expect(out).toContain(`href="${prefix}style.css"`)
    expect(out).toContain('href="//example.com"')
    const js = 'import "/src/App.jsx"\nimport { x } from "/lib/x.js"\nimport("/lazy.js")'
    const outJs = rewriteAbsoluteUrls(js, prefix)
    expect(outJs).toContain(`import "${prefix}src/App.jsx"`)
    expect(outJs).toContain(`from "${prefix}lib/x.js"`)
    expect(outJs).toContain(`import("${prefix}lazy.js")`)
    // HTML pages carry the shim that keeps HMR sockets inside the preview.
    const shimmed = injectWebSocketShim('<html><head></head><body>x</body></html>', prefix)
    expect(shimmed).toContain('window.WebSocket=W')
    expect(shimmed).toContain('adnova:preview-picked')
    expect(shimmed).toContain(JSON.stringify(prefix.replace(/\/$/, '')))
    expect(shimmed.indexOf('<script>')).toBeLessThan(shimmed.indexOf('</head>'))
    const script = shimmed.match(/<script>([\s\S]*)<\/script>/)?.[1]
    expect(script).toBeTruthy()
    expect(() => new Function(script!)).not.toThrow()
  })

  test('ignores ANSI colour codes that split the URL', () => {
    const coloured = '  \u001b[32m➜\u001b[39m  \u001b[1mLocal\u001b[22m:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m'
    expect(stripAnsi(coloured)).toContain('http://localhost:5173/')
    expect(detectPortFromLine(coloured)).toBe(5173)
  })
})

describe('dev-server preview', () => {
  test('starts a Node dev script that honours PORT and proxies it', async () => {
    const client = await new Client().bootstrap()
    const registered = await client.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'preview@example.com', password: 'password1234', name: 'Preview' },
    })
    expect(registered.status).toBe(201)

    const projectId = await newProject(client, 'Node dev server')
    await writeFile(
      client,
      projectId,
      'package.json',
      JSON.stringify({ name: 'dev-app', type: 'module', scripts: { dev: 'node server.js' } }, null, 2),
    )
    await writeFile(
      client,
      projectId,
      'server.js',
      `import { createServer } from 'node:http'
const port = Number(process.env.PORT)
createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, path: req.url, honoursPort: true }))
}).listen(port, '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + port))
`,
    )

    const started = await client.request(`/api/projects/${projectId}/preview/start`, { method: 'POST' })
    expect(started.status).toBe(200)
    expect(started.body.preview.status).toBe('running')
    expect(started.body.preview.command).toContain('run dev')
    const port = started.body.preview.port
    expect(port).toBeGreaterThan(1024)

    const proxied = await client.request(`/api/projects/${projectId}/preview/demo?x=1`)
    expect(proxied.status).toBe(200)
    expect(proxied.body.ok).toBe(true)
    expect(proxied.body.honoursPort).toBe(true)
    // query strings must survive the proxy
    expect(proxied.body.path).toBe('/demo?x=1')

    const stopped = await client.request(`/api/projects/${projectId}/preview/stop`, { method: 'POST' })
    expect(stopped.body.preview.status).toBe('stopped')
    await Bun.sleep(400)
    const closed = await fetch(`http://127.0.0.1:${port}/demo`).then(
      () => false,
      () => true,
    )
    expect(closed).toBe(true)
  }, 60_000)

  test('detects the port of a server that ignores PORT, like Vite', async () => {
    const client = await new Client().bootstrap()
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'preview@example.com', password: 'password1234' },
    })
    const projectId = await newProject(client, 'Vite-like dev server')
    const ownPort = await freePort()
    await writeFile(
      client,
      projectId,
      'package.json',
      JSON.stringify({ name: 'viteish', type: 'module', scripts: { dev: 'node server.js' } }, null, 2),
    )
    // Ignores process.env.PORT entirely, exactly like `vite` without --port.
    await writeFile(
      client,
      projectId,
      'server.js',
      `import { createServer } from 'node:http'
const port = ${ownPort}
createServer((req, res) => {
  if (req.url === '/main.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' })
    return res.end('document.getElementById("app").textContent = "module ran"')
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<div id="app">vite-ish preview</div><script type="module" src="/main.js"></script>')
}).listen(port, '127.0.0.1', () => {
  console.log('')
  console.log('  VITE v5.4.0  ready in 120 ms')
  console.log('')
  console.log('  ➜  Local:   http://localhost:' + port + '/')
  console.log('  ➜  Network: http://192.168.1.10:' + port + '/')
})
`,
    )

    const started = await client.request(`/api/projects/${projectId}/preview/start`, { method: 'POST' })
    expect(started.status).toBe(200)
    expect(started.body.preview.status).toBe('running')
    expect(started.body.preview.port).toBe(ownPort)

    const proxied = await client.request(`/api/projects/${projectId}/preview/`)
    expect(proxied.status).toBe(200)
    expect(proxied.text).toContain('vite-ish preview')
    // Root-absolute assets must be rewritten so the iframe can load them.
    expect(proxied.text).toContain(`/api/projects/${projectId}/preview/main.js`)
    const module = await client.request(`/api/projects/${projectId}/preview/main.js`)
    expect(module.status).toBe(200)
    expect(module.text).toContain('module ran')

    // The sandboxed frame has an opaque origin, so its module requests have no
    // session cookie. The capability in the URL must authorise them instead.
    const tokenUrl = started.body.preview.url as string
    const anonymousPage = await fetch(`${BASE}${tokenUrl}`)
    expect(anonymousPage.status).toBe(200)
    expect(anonymousPage.headers.get('access-control-allow-origin')).toBe('*')
    const anonymousHtml = await anonymousPage.text()
    expect(anonymousHtml).toContain('vite-ish preview')
    expect(anonymousHtml).toContain('adnova:preview-picked')
    expect(anonymousHtml).toContain(`${tokenUrl}main.js`)
    const anonymousModule = await fetch(`${BASE}${tokenUrl}main.js`)
    expect(anonymousModule.status).toBe(200)
    expect(await anonymousModule.text()).toContain('module ran')
    const preflight = await fetch(`${BASE}${tokenUrl}api/data`, {
      method: 'OPTIONS',
      headers: { origin: 'null' },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
    expect((await fetch(`${BASE}/api/projects/${projectId}/preview/wrong-token/`)).status).toBe(404)

    await client.request(`/api/projects/${projectId}/preview/stop`, { method: 'POST' })
  }, 60_000)

  test('reports a failed start when the dev script cannot run', async () => {
    const client = await new Client().bootstrap()
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'preview@example.com', password: 'password1234' },
    })
    const projectId = await newProject(client, 'Broken dev script')
    await writeFile(
      client,
      projectId,
      'package.json',
      JSON.stringify({ name: 'broken', scripts: { dev: 'node missing.js' } }, null, 2),
    )
    const startedAt = Date.now()
    const started = await client.request(`/api/projects/${projectId}/preview/start`, { method: 'POST' })
    const elapsed = Date.now() - startedAt
    expect(started.status).toBe(502)
    expect(started.body.preview.status).toBe('failed')
    // The error names the exact missing file so the agent can fix the project.
    expect(String(started.body.preview.error)).toContain('missing.js')
    // A broken script must fail fast, not wait out the 45 s readiness timeout.
    expect(elapsed).toBeLessThan(15_000)
  }, 60_000)

  test('revokes and rotates a preview token on stop and restart', async () => {
    const client = await login(await new Client().bootstrap())
    const projectId = await newProject(client, 'Token lifecycle preview')
    await writeFile(client, projectId, 'index.html', '<h1>token lifecycle</h1>')
    try {
      const started = await client.request(`/api/projects/${projectId}/preview/start`, {
        method: 'POST',
      })
      expect(started.status).toBe(200)
      expect(started.body.preview.status).toBe('running')
      const firstUrl = started.body.preview.url as string
      expect((await fetch(`${BASE}${firstUrl}`)).status).toBe(200)

      const stopped = await client.request(`/api/projects/${projectId}/preview/stop`, {
        method: 'POST',
      })
      expect(stopped.status).toBe(200)
      expect(stopped.body.preview.status).toBe('stopped')
      expect((await fetch(`${BASE}${firstUrl}`)).status).toBe(404)
      expect(
        (
          await fetch(`${BASE}${firstUrl}`, {
            method: 'OPTIONS',
            headers: { origin: 'null' },
          })
        ).status,
      ).toBe(404)

      const restarted = await client.request(`/api/projects/${projectId}/preview/start`, {
        method: 'POST',
      })
      expect(restarted.status).toBe(200)
      expect(restarted.body.preview.status).toBe('running')
      const secondUrl = restarted.body.preview.url as string
      expect(secondUrl).not.toBe(firstUrl)
      expect((await fetch(`${BASE}${firstUrl}`)).status).toBe(404)
      expect((await fetch(`${BASE}${secondUrl}`)).status).toBe(200)
    } finally {
      await client.request(`/api/projects/${projectId}/preview/stop`, { method: 'POST' })
    }
  }, 60_000)

  test('rejects a preview token from another project', async () => {
    const client = await login(await new Client().bootstrap())
    const projectA = await newProject(client, 'Token project A')
    const projectB = await newProject(client, 'Token project B')
    await writeFile(client, projectA, 'index.html', '<h1>project A</h1>')
    await writeFile(client, projectB, 'index.html', '<h1>project B</h1>')
    try {
      const startedA = await client.request(`/api/projects/${projectA}/preview/start`, {
        method: 'POST',
      })
      const startedB = await client.request(`/api/projects/${projectB}/preview/start`, {
        method: 'POST',
      })
      expect(startedA.status).toBe(200)
      expect(startedB.status).toBe(200)
      const tokenA = startedA.body.preview.token as string
      const tokenB = startedB.body.preview.token as string
      const urlA = startedA.body.preview.url as string
      const urlB = startedB.body.preview.url as string

      expect((await fetch(`${BASE}${urlA}`)).status).toBe(200)
      expect((await fetch(`${BASE}${urlB}`)).status).toBe(200)
      expect((await fetch(`${BASE}/api/projects/${projectB}/preview/${tokenA}/`)).status).toBe(404)
      expect((await fetch(`${BASE}/api/projects/${projectA}/preview/${tokenB}/`)).status).toBe(404)
      expect(
        (
          await fetch(`${BASE}/api/projects/${projectB}/preview/${tokenA}/`, {
            method: 'OPTIONS',
            headers: { origin: 'null' },
          })
        ).status,
      ).toBe(404)
    } finally {
      await client.request(`/api/projects/${projectA}/preview/stop`, { method: 'POST' })
      await client.request(`/api/projects/${projectB}/preview/stop`, { method: 'POST' })
    }
  }, 60_000)

  test('forwards a WebSocket upgrade to the preview dev server', async () => {
    const client = await new Client().bootstrap()
    await client.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'preview@example.com', password: 'password1234' },
    })
    const projectId = await newHmrProject(client, 'HMR dev server')

    const started = await client.request(`/api/projects/${projectId}/preview/start`, { method: 'POST' })
    expect(started.body.preview.status).toBe('running')

    // The proxied page teaches HMR clients to keep their socket in the preview.
    const page = await client.request(`/api/projects/${projectId}/preview/`)
    expect(page.text).toContain('window.WebSocket=W')
    expect(page.text).toContain(`/api/projects/${projectId}/preview`)

    const tokenResponse = await client.request('/api/auth/tokens', {
      method: 'POST',
      body: { name: 'hmr test' },
    })
    expect(tokenResponse.status).toBe(201)

    const socket = new WebSocket(
      `ws://127.0.0.1:${PORT}/api/projects/${projectId}/preview/hmr?token=${encodeURIComponent(tokenResponse.body.token)}`,
    )
    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no reply from the dev server socket')), 10_000)
      socket.addEventListener('open', () => socket.send('ping'))
      socket.addEventListener('message', (event) => {
        clearTimeout(timer)
        resolve(String(event.data))
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('websocket error before a reply arrived'))
      })
    })
    expect(reply).toBe('hmr:ping')
    socket.close()

    // The opaque-origin frame may also open HMR without a session cookie.
    const tokenSocket = new WebSocket(
      `ws://127.0.0.1:${PORT}${started.body.preview.url}hmr`,
    )
    const tokenReply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no reply on the token socket')), 10_000)
      tokenSocket.addEventListener('open', () => tokenSocket.send('token-ping'))
      tokenSocket.addEventListener('message', (event) => {
        clearTimeout(timer)
        resolve(String(event.data))
      })
      tokenSocket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('token websocket error before a reply arrived'))
      })
    })
    expect(tokenReply).toBe('hmr:token-ping')
    tokenSocket.close()

    const oldTokenUrl = started.body.preview.url as string
    const stopped = await client.request(`/api/projects/${projectId}/preview/stop`, {
      method: 'POST',
    })
    expect(stopped.status).toBe(200)
    expect(await socketOutcome(`ws://127.0.0.1:${PORT}${oldTokenUrl}hmr`)).not.toBe('opened')

    const restarted = await client.request(`/api/projects/${projectId}/preview/start`, {
      method: 'POST',
    })
    expect(restarted.status).toBe(200)
    const newTokenUrl = restarted.body.preview.url as string
    expect(newTokenUrl).not.toBe(oldTokenUrl)
    expect(await socketOutcome(`ws://127.0.0.1:${PORT}${oldTokenUrl}hmr`)).not.toBe('opened')

    const newTokenSocket = new WebSocket(`ws://127.0.0.1:${PORT}${newTokenUrl}hmr`)
    const newTokenReply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no reply on the restarted token socket')), 10_000)
      newTokenSocket.addEventListener('open', () => newTokenSocket.send('new-token-ping'))
      newTokenSocket.addEventListener('message', (event) => {
        clearTimeout(timer)
        resolve(String(event.data))
      })
      newTokenSocket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('restarted token websocket error before a reply arrived'))
      })
    })
    expect(newTokenReply).toBe('hmr:new-token-ping')
    newTokenSocket.close()

    await client.request(`/api/projects/${projectId}/preview/stop`, { method: 'POST' })
  }, 60_000)

  test('rejects a preview token from another project on the HMR socket', async () => {
    const client = await login(await new Client().bootstrap())
    const projectA = await newHmrProject(client, 'HMR token A')
    const projectB = await newHmrProject(client, 'HMR token B')
    try {
      const startedA = await client.request(`/api/projects/${projectA}/preview/start`, {
        method: 'POST',
      })
      const startedB = await client.request(`/api/projects/${projectB}/preview/start`, {
        method: 'POST',
      })
      expect(startedA.body.preview.status).toBe('running')
      expect(startedB.body.preview.status).toBe('running')
      const tokenA = startedA.body.preview.token as string
      const urlA = startedA.body.preview.url as string
      const urlB = startedB.body.preview.url as string

      // Both tokenized sockets work on their own project, so the rejection below
      // is project scoping rather than a dead preview or bad token.
      expect(await socketReply(`ws://127.0.0.1:${PORT}${urlA}hmr`, 'a-ping')).toBe('hmr:a-ping')
      expect(await socketReply(`ws://127.0.0.1:${PORT}${urlB}hmr`, 'b-ping')).toBe('hmr:b-ping')

      const outcome = await socketOutcome(
        `ws://127.0.0.1:${PORT}/api/projects/${projectB}/preview/${tokenA}/hmr`,
      )
      expect(outcome).not.toBe('opened')
      expect(outcome).not.toBe('timeout')
    } finally {
      await client.request(`/api/projects/${projectA}/preview/stop`, { method: 'POST' })
      await client.request(`/api/projects/${projectB}/preview/stop`, { method: 'POST' })
    }
  }, 60_000)
})
