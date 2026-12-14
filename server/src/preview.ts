import type { ServerWebSocket } from 'bun'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { augmentPath, redactSecrets, scrubEnv } from '@adnova/core'
import type { WorkspaceManager } from './workspace'

export interface PreviewState {
  projectId: string
  port: number
  url: string
  /**
   * When the dev script starts both an Express backend and a Vite dev server
   * (e.g. `bun run server/src/index.ts & vite --config frontend/vite.config.ts`),
   * this holds the Vite dev server port so frontend asset requests can be
   * proxied to it instead of the Express backend (which only serves API routes
   * in development mode).
   */
  vitePort?: number
  /**
   * Capability for the sandboxed preview. The frame has an opaque origin, so
   * its subresources cannot present the app session cookie; this token in the
   * path authorises them instead.
   */
  token: string
  command: string
  status: 'starting' | 'running' | 'stopped' | 'failed'
  logs: string[]
  startedAt: number
  error?: string
}

const LOG_LIMIT = 200
// CSI colour sequences and OSC links: Vite, Next and friends colourise their
// startup banner, which breaks naive URL parsing ("localhost:\x1b[1m5173").
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g

export function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, '')
}

/**
 * Starts the project's own dev server on an isolated loopback port and proxies
 * it through the authenticated application origin. The port is never exposed
 * publicly: only /api/projects/:id/preview/* reaches it.
 */
export class PreviewManager {
  private sessions = new Map<string, PreviewState>()
  private processes = new Map<string, ReturnType<typeof Bun.spawn>>()
  private staticServers = new Map<string, ReturnType<typeof Bun.serve>>()
  /** Secret values to mask in dev-server logs, per project. */
  private redactions = new Map<string, string[]>()
  /**
   * Projects whose dev server was stopped on purpose. Their exit must not be
   * mistaken for a crash and replaced with a static fallback — otherwise
   * "Stop preview" would leave a server answering on the old port/token.
   */
  private stoppedByUser = new Set<string>()

  constructor(
    private workspaces: WorkspaceManager,
    private options: {
      /** Decrypted per-project secrets, injected into the dev server. */
      secrets?: (projectId: string) => Record<string, string>
    } = {},
  ) {}

  get(projectId: string): PreviewState | undefined {
    return this.sessions.get(projectId)
  }

  private log(projectId: string, chunk: string): void {
    const state = this.sessions.get(projectId)
    if (!state) return
    const redactions = this.redactions.get(projectId) ?? []
    for (const raw of chunk.split('\n').filter(Boolean)) {
      const line = redactSecrets(stripAnsi(raw), redactions)
      state.logs.push(line.slice(0, 500))
      // Frameworks such as Vite and Next ignore PORT and print the port they
      // actually bound. Trust that over the port we asked for.
      if (state.status === 'starting') {
        // Don't overwrite state.port based on log detection — state.port is
        // the port we passed via PORT env var, and the dev server should listen
        // on it. We only log detected ports for diagnostics.
        const detected = detectPortFromLine(line)
        if (detected && detected !== state.port) {
          console.log(
            `[adnova] dev server announced port ${detected}, but keeping configured port ${state.port}`
          )
        }
        // Vite prints "Local:   http://localhost:5174/" — capture its port so
        // frontend asset requests can be proxied to the Vite dev server instead
        // of the Express backend (which only serves API routes in dev mode).
        const viteMatch = line.match(/Local:\s*http:\/\/localhost:(\d{2,5})\//)
        if (viteMatch) {
          const vitePort = Number(viteMatch[1])
          if (vitePort && vitePort !== state.port) state.vitePort = vitePort
        }
      }
    }
    if (state.logs.length > LOG_LIMIT) state.logs.splice(0, state.logs.length - LOG_LIMIT)
  }

  async start(projectId: string): Promise<PreviewState> {
    const existing = this.sessions.get(projectId)
    if (existing && existing.status === 'running') return existing
    await this.stop(projectId)
    this.stoppedByUser.delete(projectId)

    const workspace = this.workspaces.rootFor(projectId)
    const port = await freePort()
    const token = randomUUID().replace(/-/g, '')
    const injected = this.options.secrets?.(projectId) ?? {}
    this.redactions.set(projectId, Object.values(injected))
    const command = await detectCommand(workspace.root)
    const state: PreviewState = {
      projectId,
      port,
      url: `/api/projects/${projectId}/preview/${token}/`,
      token,
      command: command.description,
      status: 'starting',
      logs: [],
      startedAt: Date.now(),
    }
    this.sessions.set(projectId, state)

    try {
      if (command.kind === 'static') {
        const root = workspace.root
        const server = Bun.serve({
          port,
          hostname: '127.0.0.1',
          async fetch(req) {
            const url = new URL(req.url)
            let path = decodeURIComponent(url.pathname)
            if (path.endsWith('/')) path += 'index.html'
            const candidate = join(root, path)
            if (!candidate.startsWith(root)) return new Response('Forbidden', { status: 403 })
            if (existsSync(candidate)) {
              return new Response(Bun.file(candidate))
            }
            const index = join(root, 'index.html')
            if (existsSync(index)) return new Response(Bun.file(index))
            return new Response('Not found', { status: 404 })
          },
        })
        this.staticServers.set(projectId, server)
        state.status = 'running'
        this.log(projectId, `Static preview serving ${workspace.root} on 127.0.0.1:${port}`)
        return state
      }

      if (!command.argv) {
        state.status = 'failed'
        state.error = command.error ?? 'No package.json dev/start script and no index.html to serve.'
        return state
      }

      const proc = Bun.spawn(command.argv, {
        cwd: workspace.root,
        env: augmentPath({
          ...scrubEnv(process.env),
          ...injected,
          PORT: String(port),
          HOST: '0.0.0.0',
          BROWSER: 'none',
          CI: '1',
          NO_COLOR: '1',
          FORCE_COLOR: '0',
        }),
        stdout: 'pipe',
        stderr: 'pipe',
      })
      this.processes.set(projectId, proc)
      void pump(proc.stdout, (chunk) => this.log(projectId, chunk))
      void pump(proc.stderr, (chunk) => this.log(projectId, chunk))
      let exitedWith: number | null = null
      void proc.exited.then(async (code) => {
        exitedWith = code
        // A deliberate stop is not a crash: never revive the preview as a
        // static fallback, or the old port and token would keep working.
        if (this.stoppedByUser.has(projectId)) return
        const current = this.sessions.get(projectId)
        if (current && current.status === 'running') {
          current.status = code === 0 ? 'stopped' : 'failed'
          if (code !== 0) current.error = `Dev server exited with code ${code}`
        }
        // If the dev server exited immediately with an error, fall back to
        // serving static files if index.html exists.
        if (code !== null && code !== 0 && current && current.status !== 'running') {
          const indexPath = join(workspace.root, 'index.html')
          if (existsSync(indexPath)) {
            try {
              await this.stop(projectId)
              const staticServer = Bun.serve({
                port,
                hostname: '127.0.0.1',
                async fetch(req) {
                  const url = new URL(req.url)
                  let path = decodeURIComponent(url.pathname)
                  if (path.endsWith('/')) path += 'index.html'
                  const candidate = join(workspace.root, path)
                  if (!candidate.startsWith(workspace.root)) return new Response('Forbidden', { status: 403 })
                  if (existsSync(candidate)) {
                    return new Response(Bun.file(candidate))
                  }
                  const index = join(workspace.root, 'index.html')
                  if (existsSync(index)) return new Response(Bun.file(index))
                  return new Response('Not found', { status: 404 })
                },
              })
              this.staticServers.set(projectId, staticServer)
              current.status = 'running'
              current.error = undefined
              this.log(projectId, `Static fallback serving ${workspace.root} on 127.0.0.1:${port}`)
            } catch {
              // static fallback also failed, leave as failed
            }
          }
        }
      })

      const ready = await waitForHttp(() => state.port, 45_000, () => exitedWith !== null)
      if (!ready) {
        state.status = 'failed'
        // A dead process must not make the UI wait for the full timeout.
        state.error =
          (exitedWith !== null
            ? `The dev server exited (code ${exitedWith}) before it started listening.\n`
            : 'The dev server did not respond within 45 seconds. Check the preview logs.\n') +
          state.logs.slice(-6).join('\n')
        await this.stop(projectId)
        state.status = 'failed'
        this.sessions.set(projectId, state)
        return state
      }
      state.status = 'running'
      return state
    } catch (err) {
      state.status = 'failed'
      state.error = err instanceof Error ? err.message : String(err)
      return state
    }
  }

  /**
   * Stops a dev server and every child it spawned. `bun run dev` launches
   * npm/vite under a second process; on Windows only the direct child dies
   * with proc.kill(), leaving the real server bound to the preview port.
   */
  private killProcessTree(proc: ReturnType<typeof Bun.spawn>): void {
    if (process.platform === 'win32' && proc.pid) {
      const taskkill = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\taskkill.exe`
      try {
        Bun.spawnSync([taskkill, '/pid', String(proc.pid), '/T', '/F'], {
          stdout: 'ignore',
          stderr: 'ignore',
        })
        return
      } catch {
        /* fall back to proc.kill below */
      }
    }
    try {
      proc.kill('SIGTERM')
    } catch {
      return
    }
    setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }, 1500)
  }

  async stop(projectId: string): Promise<void> {
    // Mark first: the exit handler treats this as deliberate and will not
    // replace the preview with a static fallback.
    this.stoppedByUser.add(projectId)
    const session = this.sessions.get(projectId)
    if (session) session.status = 'stopped'
    const proc = this.processes.get(projectId)
    if (proc) {
      this.processes.delete(projectId)
      this.killProcessTree(proc)
      try {
        await Promise.race([proc.exited, new Promise((resolve) => setTimeout(resolve, 1500))])
      } catch {
        /* process already gone */
      }
    }
    const server = this.staticServers.get(projectId)
    if (server) {
      server.stop(true)
      this.staticServers.delete(projectId)
    }
    this.redactions.delete(projectId)
    if (session) session.status = 'stopped'
  }

  async restart(projectId: string): Promise<PreviewState> {
    await this.stop(projectId)
    return this.start(projectId)
  }

  /** True when a preview capability is current and the server is running. */
  authorize(projectId: string, token: string): boolean {
    const state = this.sessions.get(projectId)
    return Boolean(state && state.status === 'running' && state.token === token)
  }

  /** WebSocket target for a preview upgrade, or null when the preview is down. */
  upstreamSocketUrl(projectId: string, path: string, search = ''): string | null {
    const state = this.sessions.get(projectId)
    if (!state || state.status !== 'running') return null
    // Vite's HMR client connects via WebSocket; route to the Vite dev server
    // when both Express and Vite are running.
    const port = state.vitePort ?? state.port
    return `ws://127.0.0.1:${port}/${path.replace(/^\/+/, '')}${search}`
  }

  async proxy(
    projectId: string,
    path: string,
    req: Request,
    prefix = `/api/projects/${projectId}/preview/`,
  ): Promise<Response> {
    const state = this.sessions.get(projectId)
    if (!state || state.status !== 'running') {
      return new Response('Preview is not running. Start the preview first.', { status: 409 })
    }
    // Keep the query string: Vite and friends rely on it for module transforms.
    let search = ''
    try {
      search = new URL(req.url).search
    } catch {
      /* relative URL */
    }
    // When the dev script starts both an Express backend and a Vite dev server,
    // route frontend requests (non-API) to Vite and API requests to Express.
    const isApi = path.startsWith('/api/')
    const upstreamPort = state.vitePort && !isApi ? state.vitePort : state.port
    const target = `http://127.0.0.1:${upstreamPort}/${path.replace(/^\/+/, '')}${search}`
    const headers = new Headers()
    const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`
    req.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (['host', 'cookie', 'authorization', 'connection', 'accept-encoding'].includes(lower)) return
      if (lower.startsWith('x-adnova')) return
      // A sandboxed frame sends Origin: null and would put the preview token in
      // Referer. Present the request to the project's dev server as a local one.
      if (lower === 'origin' && value === 'null') {
        headers.set('origin', upstreamOrigin)
        return
      }
      if (lower === 'referer') {
        headers.set('referer', `${upstreamOrigin}/`)
        return
      }
      headers.set(key, value)
    })
    try {
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      })
      const outHeaders = new Headers(upstream.headers)
      outHeaders.delete('content-encoding')
      outHeaders.delete('content-length')
      outHeaders.delete('transfer-encoding')
      outHeaders.set('cache-control', 'no-store')
      // The preview document has an opaque origin, so module scripts and fetch
      // calls are cross-origin even though the URL shares the app host. The
      // path token, not the session cookie, authorises these requests.
      outHeaders.set('access-control-allow-origin', '*')
      outHeaders.set('cross-origin-resource-policy', 'cross-origin')

      // Dev servers emit root-absolute URLs (/main.js, /@vite/client, /src/App.jsx).
      // Behind the preview prefix those would resolve to the application origin,
      // so text responses are rewritten to stay inside the authenticated proxy.
      const contentType = (upstream.headers.get('content-type') ?? '').toLowerCase()
      const textish =
        contentType.includes('text/html') ||
        contentType.includes('javascript') ||
        contentType.includes('text/css') ||
        contentType.includes('application/json') ||
        contentType.includes('text/plain') ||
        contentType.includes('source-map')
      if (textish && req.method !== 'HEAD') {
        const body = await upstream.text()
        const rewritten = rewriteAbsoluteUrls(body, prefix)
        return new Response(
          contentType.includes('text/html') ? injectWebSocketShim(rewritten, prefix) : rewritten,
          { status: upstream.status, headers: outHeaders },
        )
      }
      return new Response(upstream.body, { status: upstream.status, headers: outHeaders })
    } catch (err) {
      return new Response(
        `Preview proxy error: ${err instanceof Error ? err.message : String(err)}`,
        { status: 502 },
      )
    }
  }
}

/**
 * HMR clients open their socket at the dev-server root (Vite: "/", Next:
 * "/_next/webpack-hmr"). Inside the preview iframe that would reach the
 * application origin, where no preview lives, so same-origin sockets are
 * re-pointed at the preview prefix before they connect. The server then
 * forwards the upgrade to the dev server.
 */
export function injectWebSocketShim(html: string, prefix: string): string {
  const base = prefix.replace(/\/$/, '')
  const script =
    `<script>(function(){var p=${JSON.stringify(prefix)},b=${JSON.stringify(base)},N=window.WebSocket;` +
    `function W(u,o){try{var x=new URL(u,location.href);` +
    `if(x.host===location.host&&x.pathname.indexOf(p)!==0){u=x.protocol+"//"+x.host+b+x.pathname+x.search}}catch(e){}` +
    `return o===undefined?new N(u):new N(u,o)}` +
    `W.prototype=N.prototype;W.CONNECTING=N.CONNECTING;W.OPEN=N.OPEN;W.CLOSING=N.CLOSING;W.CLOSED=N.CLOSED;` +
    `window.WebSocket=W;` +
    // Runtime requests from an opaque-origin frame are cross-origin and carry
    // no session cookie. Keep root-absolute fetches inside the token prefix so
    // the project's own dev server still answers them.
    `var F=window.fetch;if(F){window.fetch=function(i,o){try{if(typeof i==="string"&&i.charAt(0)==="/"&&i.charAt(1)!=="/"&&i.indexOf(p)!==0)i=b+i}catch(e){}return F.call(this,i,o)}}` +
    `var X=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){try{if(typeof u==="string"&&u.charAt(0)==="/"&&u.charAt(1)!=="/"&&u.indexOf(p)!==0)arguments[1]=b+u}catch(e){}return X.apply(this,arguments)};` +
    // Element picker: the parent cannot read this document's DOM once the
    // iframe is sandboxed, so the frame reports the click over postMessage.
    `var d=document,active=false,outlines=new Map();` +
    `function sel(el){var parts=[],cur=el;while(cur&&cur.tagName&&parts.length<6){` +
    `if(cur.id){parts.unshift("#"+(window.CSS&&CSS.escape?CSS.escape(cur.id):cur.id));break}` +
    `var t=cur.getAttribute&&cur.getAttribute("data-testid");` +
    `if(t){parts.unshift("[data-testid=\\""+String(t).replace(/\\"/g,"\\\\\\"")+"\\"]");break}` +
    `var tag=cur.tagName.toLowerCase(),par=cur.parentElement;if(!par){parts.unshift(tag);break}` +
    `var same=[];for(var i=0;i<par.children.length;i++){if(par.children[i].tagName===cur.tagName)same.push(par.children[i])}` +
    `parts.unshift(same.length>1?tag+":nth-of-type("+(same.indexOf(cur)+1)+")":tag);cur=par}` +
    `return parts.join(" > ")}` +
    `function pagePath(){var x=location.pathname;if(x.indexOf(p)===0){x=x.slice(p.length);return "/"+x.replace(/^\\/+/,"")}return "/"}` +
    `function hl(e){var t=e.target;if(!t||!t.style||outlines.has(t))return;outlines.set(t,t.style.outline);t.style.outline="2px solid #6ea8fe"}` +
    `function unhl(e){var t=e.target;if(!t||!outlines.has(t))return;t.style.outline=outlines.get(t)||"";outlines.delete(t)}` +
    `function stop(){if(!active)return;active=false;d.removeEventListener("mouseover",hl,true);` +
    `d.removeEventListener("mouseout",unhl,true);d.removeEventListener("click",click,true);` +
    `d.removeEventListener("keydown",key,true);outlines.forEach(function(o,e){e.style.outline=o});outlines.clear()}` +
    `function start(){if(active)return;active=true;d.addEventListener("mouseover",hl,true);` +
    `d.addEventListener("mouseout",unhl,true);d.addEventListener("click",click,true);` +
    `d.addEventListener("keydown",key,true)}` +
    `function click(e){if(!active)return;e.preventDefault();e.stopPropagation();` +
    `if(e.stopImmediatePropagation)e.stopImmediatePropagation();var t=e.target;` +
    `if(t&&t.nodeType===1){var s=sel(t),pa=pagePath();stop();` +
    `var r=t.getBoundingClientRect(),c=window.getComputedStyle(t),st={},SK=["display","position","color","background-color","font-size","font-weight","border-radius","padding","margin","border"];` +
    `for(var i=0;i<SK.length;i++){st[SK[i]]=c.getPropertyValue(SK[i])}` +
    `window.parent.postMessage({type:"adnova:preview-picked",selector:s,path:pa,` +
    `tag:t.tagName.toLowerCase(),text:((t.innerText||t.textContent||"")+"").replace(/\\s+/g," ").trim().slice(0,300),` +
    `rect:{x:r.x,y:r.y,width:r.width,height:r.height},styles:st},"*")}}` +
    `function key(e){if(e.key!=="Escape")return;stop();window.parent.postMessage({type:"adnova:preview-pick-cancelled"},"*")}` +
    `window.addEventListener("message",function(e){if(e.source!==window.parent)return;` +
    `var m=e.data;if(!m||m.type!=="adnova:preview-pick")return;if(m.active===true)start();else stop()});` +
    `})();</script>`
  return html.includes('</head>') ? html.replace('</head>', `${script}</head>`) : script + html
}

interface PreviewBridge {
  upstream: WebSocket
  open: boolean
  queue: Array<string | Uint8Array>
}

const bridges = new WeakMap<object, PreviewBridge>()

/** Connects a browser socket to the dev server and relays frames both ways. */
export function attachPreviewUpstream(ws: ServerWebSocket<unknown>, url: string): void {
  const bridge: PreviewBridge = { upstream: new WebSocket(url), open: false, queue: [] }
  bridges.set(ws, bridge)
  bridge.upstream.addEventListener('open', () => {
    bridge.open = true
    for (const queued of bridge.queue.splice(0)) {
      try {
        bridge.upstream.send(queued)
      } catch {
        /* upstream closed */
      }
    }
  })
  bridge.upstream.addEventListener('message', (event) => {
    try {
      ws.send(event.data as string | Uint8Array)
    } catch {
      bridge.upstream.close()
    }
  })
  const drop = () => {
    bridges.delete(ws)
    try {
      ws.close()
    } catch {
      /* already closed */
    }
  }
  bridge.upstream.addEventListener('close', drop)
  bridge.upstream.addEventListener('error', drop)
}

export function forwardPreviewMessage(ws: ServerWebSocket<unknown>, message: string | Uint8Array): void {
  const bridge = bridges.get(ws)
  if (!bridge) return
  if (!bridge.open) {
    bridge.queue.push(message)
    return
  }
  try {
    bridge.upstream.send(message)
  } catch {
    /* upstream closed */
  }
}

export function closePreviewUpstream(ws: ServerWebSocket<unknown>): void {
  const bridge = bridges.get(ws)
  if (!bridge) return
  bridges.delete(ws)
  try {
    bridge.upstream.close()
  } catch {
    /* already closed */
  }
}

async function pump(
  stream: ReadableStream<Uint8Array> | null,
  onChunk: (text: string) => void,
): Promise<void> {
  if (!stream) return
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      onChunk(decoder.decode(value, { stream: true }))
    }
  } finally {
    reader.releaseLock()
  }
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
  const port = server.port ?? 0
  server.stop(true)
  return port
}

async function waitForHttp(
  currentPort: () => number,
  timeoutMs: number,
  hasExited: () => boolean = () => false,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (hasExited()) return false
    const port = currentPort()
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(2000),
      })
      if (res.status < 500) return true
    } catch {
      /* not up yet, or the log told us about a new port */
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

/**
 * Extracts the port a dev server announced, e.g.
 *   Vite:  "  Local:   http://localhost:5173/"
 *   Next:  "- ready started server on 0.0.0.0:3000, url: http://localhost:3000"
 *   other: "listening on http://127.0.0.1:8080"
 * Only loopback hostnames count, so a LAN address or an HMR socket port in the
 * same line cannot hijack the preview.
 */
/**
 * Rewrites root-relative references so a proxied dev server keeps its assets
 * under the preview prefix. Only attribute values, import specifiers and CSS
 * url() are touched; protocol-relative "//host" URLs are left alone.
 */
export function rewriteAbsoluteUrls(body: string, prefix: string): string {
  return body
    .replace(/(\b(?:src|href)\s*=\s*["'])\/(?!\/)/g, `$1${prefix}`)
    .replace(/(\bfrom\s*["'])\/(?!\/)/g, `$1${prefix}`)
    .replace(/(\bimport\s*\(\s*["'])\/(?!\/)/g, `$1${prefix}`)
    .replace(/(\bimport\s+["'])\/(?!\/)/g, `$1${prefix}`)
    .replace(/(url\(\s*["']?)\/(?!\/)/g, `$1${prefix}`)
}

export function detectPortFromLine(rawLine: string): number | null {
  const line = stripAnsi(rawLine)
  const match = line.match(/(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):(\d{2,5})\b/)
  if (!match) return null
  const port = Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return port
}

/**
 * Resolves a package manager to an executable that can be spawned even when it
 * is not on the inherited PATH (for example bun running a server script).
 */
function resolveManager(manager: string): string {
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    const found = Bun.which(manager)
    if (found) return found
  }
  if (manager === 'bun' && typeof process !== 'undefined' && process.execPath) {
    return process.execPath
  }
  return manager
}

/**
 * Detects whether a package.json script references entry files that do not
 * exist in the workspace. Agents sometimes write a dev script before creating
 * the files it references; spawning such a script always exits with code 1.
 *
 * Handles `cd <dir>` so that file references after a directory change resolve
 * against the new working directory (e.g.
 * `cd frontend && vite --config vite.config.ts` finds `frontend/vite.config.ts`).
 */
function scriptReferencesMissingFiles(script: string, root: string): { missing: string[] } | null {
  const FILE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue)$/i
  const missing: string[] = []
  let currentDir = root
  const tokens = script.split(/(?:&&|\|\||&|\||;|\s)+/)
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
    // Skip HTML files — they are not runnable scripts for `bun run`.
    if (/\.html?$/i.test(token)) continue
    if (!FILE_EXT.test(token)) continue
    if (token.includes(':') || /^https?:/.test(token)) continue
    if (!existsSync(join(currentDir, token))) missing.push(token)
  }
  return missing.length ? { missing } : null
}

/**
 * When a dev script references a file that doesn't exist, try to auto-correct
 * it to a likely real path (e.g. "server/index.ts" → "server/src/index.ts") by
 * inserting a "src/" segment. Persists the fix to package.json so the preview
 * can start without manual editing.
 */
async function autoCorrectDevScript(root: string, pkg: { scripts?: Record<string, string> }, missing: string[]): Promise<string[]> {
  const corrected: string[] = []
  for (const file of missing) {
    const parts = file.split('/')
    // Try inserting "src/" before the final segment: server/index.ts → server/src/index.ts
    if (parts.length >= 2) {
      const candidate = [...parts.slice(0, -1), 'src', parts[parts.length - 1]].join('/')
      if (existsSync(join(root, candidate))) {
        for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
          if (script.includes(file)) {
            pkg.scripts![name] = script.split(file).join(candidate)
          }
        }
        await writeFile(join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
        corrected.push(`${file} → ${candidate}`)
      }
    }
  }
  return corrected
}

async function detectCommand(
  root: string,
): Promise<{ kind: 'static' | 'script' | 'none'; description: string; argv?: string[]; error?: string }> {
  const pkgPath = join(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
      const script = pkg.scripts?.dev ? 'dev' : pkg.scripts?.start ? 'start' : null
      if (script) {
        const command = String(pkg.scripts[script])
        const broken = scriptReferencesMissingFiles(command, root)
        if (broken) {
          // The script cannot possibly start; failing fast with the exact
          // missing paths beats spawning a doomed process (and beats silently
          // serving the template page instead of the real app).
          // Try to auto-correct missing paths (e.g. "server/index.ts" → "server/src/index.ts")
          const corrected = await autoCorrectDevScript(root, pkg, broken.missing)
          if (corrected.length > 0) {
            // Re-read package.json and re-detect with the corrected dev script.
            const pkg2 = JSON.parse(await readFile(pkgPath, 'utf8'))
            const script2 = pkg2.scripts?.dev ? 'dev' : pkg2.scripts?.start ? 'start' : null
            if (script2) {
              const command2 = String(pkg2.scripts[script2])
              const broken2 = scriptReferencesMissingFiles(command2, root)
              if (!broken2) {
                const manager = existsSync(join(root, 'bun.lock')) || existsSync(join(root, 'bun.lockb'))
                  ? 'bun'
                  : existsSync(join(root, 'pnpm-lock.yaml'))
                    ? 'pnpm'
                    : existsSync(join(root, 'yarn.lock'))
                      ? 'yarn'
                      : existsSync(join(root, 'package-lock.json'))
                        ? 'npm'
                        : 'bun'
                return {
                  kind: 'script',
                  description: `auto-corrected ${corrected.join(', ')}; ${manager} run ${script2}`,
                  argv: [resolveManager(manager), 'run', script2],
                }
              }
            }
          }
          return {
            kind: 'none',
            description: `dev script references missing files`,
            error:
              `The package.json "${script}" script references files that do not exist in the workspace: ` +
              `${broken.missing.join(', ')}. Create these files or fix the script, then restart the preview.`,
          }
        }
        const manager = existsSync(join(root, 'bun.lock')) || existsSync(join(root, 'bun.lockb'))
          ? 'bun'
          : existsSync(join(root, 'pnpm-lock.yaml'))
            ? 'pnpm'
            : existsSync(join(root, 'yarn.lock'))
              ? 'yarn'
              : existsSync(join(root, 'package-lock.json'))
                ? 'npm'
                : 'bun'
        return {
          kind: 'script',
          description: `${manager} run ${script}`,
          argv: [resolveManager(manager), 'run', script],
        }
      }
    } catch {
      /* malformed package.json — fall through to static */
    }
  }
  if (existsSync(join(root, 'index.html'))) {
    return { kind: 'static', description: 'static files' }
  }
  return { kind: 'none', description: 'no dev server' }
}
