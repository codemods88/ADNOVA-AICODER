import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A console entry or uncaught exception reported by the page. */
export interface ConsoleEntry {
  level: 'error' | 'warning' | 'info' | 'debug'
  text: string
}

/** A request the page made that failed in the browser or returned an error status. */
export interface FailedRequest {
  url: string
  status?: number
  error?: string
}

export interface PageMetrics {
  title: string
  url: string
  viewport: { width: number; height: number }
  document: { width: number; height: number }
  /** Elements reaching outside the viewport, as short readable notes. */
  overflow: string[]
  brokenImages: string[]
  text: string
}

export interface PageCapture {
  png: Buffer
  metrics: PageMetrics
  console: ConsoleEntry[]
  failedRequests: FailedRequest[]
}

export interface BrowserHandle {
  /** The `DevTools listening on ws://…` URL printed by Chrome. */
  devtoolsUrl: string
  close(): Promise<void>
}

export interface BrowserLaunchInput {
  binary: string
  profileDir: string
  viewport: { width: number; height: number }
  timeoutMs: number
}

export type BrowserLauncher = (input: BrowserLaunchInput) => Promise<BrowserHandle>

export interface CaptureOptions {
  viewport?: { width: number; height: number }
  /** Cap on waiting for the page load event. */
  timeoutMs?: number
  /** Grace period after load, so late errors and 404s are collected. */
  settleMs?: number
  fullPage?: boolean
  /** Replaces the real Chrome launch; used by tests. */
  launch?: BrowserLauncher
}

const BROWSER_NAMES = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'microsoft-edge',
  'msedge',
]

const MAC_BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
]

export function missingBrowserMessage(): string {
  return (
    'No Chrome or Chromium was found, so the preview could not be rendered. ' +
    'Install Google Chrome or Chromium, or point ADNOVA_CHROME_PATH at a Chromium-based browser binary.'
  )
}

/** Locates a Chromium-based browser; `ADNOVA_CHROME_PATH` wins over auto-detection. */
export function findBrowser(explicit = process.env.ADNOVA_CHROME_PATH): string | null {
  const wanted = explicit?.trim()
  if (wanted) {
    if (wanted.includes('/') || wanted.includes('\\')) return existsSync(wanted) ? wanted : null
    return Bun.which(wanted) ?? null
  }
  for (const name of BROWSER_NAMES) {
    const found = Bun.which(name)
    if (found) return found
  }
  for (const path of MAC_BROWSERS) {
    if (existsSync(path)) return path
  }
  return null
}

/**
 * Starts Chrome headless with a throwaway profile and waits for the DevTools
 * endpoint it announces on stderr.
 */
const launchChrome: BrowserLauncher = async ({ binary, profileDir, viewport, timeoutMs }) => {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-extensions',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${viewport.width},${viewport.height}`,
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ]
  // Containers usually run as root, where Chrome's sandbox refuses to start.
  if (process.getuid?.() === 0) args.unshift('--no-sandbox')
  const proc = Bun.spawn([binary, ...args], { stdout: 'pipe', stderr: 'pipe' })

  const close = async () => {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* already gone */
    }
    await proc.exited.catch(() => undefined)
  }

  let devtoolsUrl: string
  try {
    devtoolsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`The browser did not open a DevTools endpoint within ${timeoutMs} ms.`)),
        timeoutMs,
      )
      void (async () => {
        const reader = proc.stderr.getReader()
        const decoder = new TextDecoder()
        let seen = ''
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            seen += decoder.decode(value, { stream: true })
            const match = seen.match(/DevTools listening on (ws:\/\/\S+)/)
            if (match) {
              clearTimeout(timer)
              resolve(match[1]!)
              return
            }
            if (seen.length > 16_000) seen = seen.slice(-8_000)
          }
        } catch {
          /* stream closed below */
        }
        clearTimeout(timer)
        reject(new Error(`The browser exited before opening DevTools. ${seen.slice(-400)}`.trim()))
      })()
    })
  } catch (err) {
    await close()
    throw err
  }
  return { devtoolsUrl, close }
}

interface CdpEvent {
  method?: string
  params?: Record<string, any>
}

/** Minimal Chrome DevTools Protocol client over one page socket. */
class CdpClient {
  private nextId = 0
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  private listeners = new Set<(event: CdpEvent) => void>()
  private closed = false

  private constructor(private ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      let message: any
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (typeof message.id === 'number') {
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        if (message.error) pending.reject(new Error(String(message.error.message ?? 'DevTools error')))
        else pending.resolve(message.result)
        return
      }
      for (const listener of this.listeners) listener(message)
    })
    ws.addEventListener('close', () => {
      this.closed = true
      for (const pending of this.pending.values()) {
        pending.reject(new Error('The browser closed the DevTools connection.'))
      }
      this.pending.clear()
    })
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<CdpClient> {
    const ws = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to the browser DevTools socket.')), timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('Could not connect to the browser DevTools socket.'))
      })
    })
    return new CdpClient(ws)
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error('The browser DevTools connection is closed.'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`The browser did not answer ${method} within ${timeoutMs} ms.`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  close(): void {
    try {
      this.ws.close()
    } catch {
      /* already closed */
    }
  }
}

/**
 * Runs in the page: reports its title, size, overflowing elements, images that
 * failed to decode and a text excerpt. This is what a model without vision
 * reads to spot a broken layout.
 */
const METRICS_SCRIPT = `(function(){try{
var vw=window.innerWidth,vh=window.innerHeight,overflow=[],broken=[],i,r,el,tag,cls;
var all=document.querySelectorAll('*');
for(i=0;i<all.length&&overflow.length<8;i++){
  el=all[i];r=el.getBoundingClientRect();
  if(!r.width&&!r.height)continue;
  if(r.right>vw+1||r.left<-1){
    tag=el.tagName.toLowerCase();
    cls=(typeof el.className==='string'?el.className:'').trim().split(/\\s+/).slice(0,2).join('.');
    overflow.push(tag+(cls?'.'+cls:'')+' spans x='+Math.round(r.left)+'..'+Math.round(r.right)+' of '+vw+'px');
  }
}
var imgs=document.images;
for(i=0;i<imgs.length&&broken.length<8;i++){
  if(imgs[i].complete&&imgs[i].naturalWidth===0)broken.push(imgs[i].getAttribute('src')||'(inline image)');
}
var doc=document.documentElement;
return JSON.stringify({
  title:document.title,
  url:location.href,
  viewport:{width:vw,height:vh},
  document:{width:Math.max(doc.scrollWidth,vw),height:Math.max(doc.scrollHeight,vh)},
  overflow:overflow,
  brokenImages:broken,
  text:(document.body?document.body.innerText:'').replace(/\\s+/g,' ').trim().slice(0,1500)
});
}catch(e){return JSON.stringify({error:String(e)})}})()`

function mapConsoleLevel(raw: string): ConsoleEntry['level'] {
  if (raw === 'error' || raw === 'assert') return 'error'
  if (raw === 'warning' || raw === 'warn') return 'warning'
  if (raw === 'debug' || raw === 'verbose') return 'debug'
  return 'info'
}

function formatRemoteArg(arg: any): string {
  if (!arg || typeof arg !== 'object') return String(arg ?? '')
  if ('value' in arg) return String(arg.value)
  if (typeof arg.description === 'string') return arg.description
  return String(arg.type ?? '')
}

function devtoolsHttpBase(devtoolsUrl: string): string {
  const parsed = new URL(devtoolsUrl)
  return `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}`
}

async function pageSocketUrl(base: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(3000) })
      const targets = (await response.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>
      const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl)
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
      lastError = 'no page target'
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
    await Bun.sleep(150)
  }
  throw new Error(`The browser did not expose a page target. ${lastError}`.trim())
}

async function readMetrics(cdp: CdpClient, url: string, timeoutMs: number): Promise<PageMetrics> {
  const response = await cdp.send(
    'Runtime.evaluate',
    { expression: METRICS_SCRIPT, returnByValue: true, awaitPromise: false },
    timeoutMs,
  )
  const raw = response?.result?.value
  if (typeof raw !== 'string') {
    throw new Error('The preview page did not report its layout; it may have failed to load.')
  }
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`The preview page reported unreadable layout data: ${raw.slice(0, 200)}`)
  }
  if (parsed?.error) throw new Error(`The preview page could not be inspected: ${parsed.error}`)
  return {
    title: String(parsed?.title ?? ''),
    url: String(parsed?.url ?? url),
    viewport: {
      width: Number(parsed?.viewport?.width ?? 0),
      height: Number(parsed?.viewport?.height ?? 0),
    },
    document: {
      width: Number(parsed?.document?.width ?? 0),
      height: Number(parsed?.document?.height ?? 0),
    },
    overflow: Array.isArray(parsed?.overflow) ? parsed.overflow.slice(0, 8).map(String) : [],
    brokenImages: Array.isArray(parsed?.brokenImages) ? parsed.brokenImages.slice(0, 8).map(String) : [],
    text: String(parsed?.text ?? '').slice(0, 1500),
  }
}

/**
 * Loads a URL in headless Chrome and returns a PNG, its console errors, failed
 * requests and layout checks. The browser is always closed before returning.
 */
export async function capturePage(url: string, options: CaptureOptions = {}): Promise<PageCapture> {
  const viewport = options.viewport ?? { width: 1280, height: 800 }
  const timeoutMs = options.timeoutMs ?? 20_000
  const settleMs = options.settleMs ?? 400
  const launcher = options.launch ?? launchChrome
  const binary = options.launch ? (findBrowser() ?? 'chrome') : findBrowser()
  if (!binary) throw new Error(missingBrowserMessage())

  const profileDir = await mkdtemp(join(tmpdir(), 'adnova-browser-'))
  let handle: BrowserHandle | null = null
  let cdp: CdpClient | null = null
  let unsubscribe = () => {}
  try {
    handle = await launcher({ binary, profileDir, viewport, timeoutMs })
    cdp = await CdpClient.connect(await pageSocketUrl(devtoolsHttpBase(handle.devtoolsUrl), timeoutMs), timeoutMs)

    const consoleEntries: ConsoleEntry[] = []
    const failedRequests: FailedRequest[] = []
    const requestUrls = new Map<string, string>()
    unsubscribe = cdp.on((event) => {
      const params = event.params ?? {}
      switch (event.method) {
        case 'Runtime.consoleAPICalled': {
          const text = (Array.isArray(params.args) ? params.args : [])
            .map(formatRemoteArg)
            .join(' ')
            .slice(0, 1000)
          if (text.trim()) consoleEntries.push({ level: mapConsoleLevel(String(params.type ?? 'log')), text })
          break
        }
        case 'Runtime.exceptionThrown': {
          const details = params.exceptionDetails ?? {}
          const text = String(details.exception?.description ?? details.text ?? 'Uncaught exception')
          consoleEntries.push({ level: 'error', text: text.slice(0, 1000) })
          break
        }
        case 'Log.entryAdded': {
          const entry = params.entry ?? {}
          const where = entry.url ? ` (${entry.url})` : ''
          consoleEntries.push({
            level: mapConsoleLevel(String(entry.level ?? 'info')),
            text: `${String(entry.text ?? '').slice(0, 800)}${where}`,
          })
          break
        }
        case 'Network.requestWillBeSent': {
          if (params.requestId) requestUrls.set(String(params.requestId), String(params.request?.url ?? ''))
          break
        }
        case 'Network.responseReceived': {
          const status = Number(params.response?.status ?? 0)
          if (status >= 400) failedRequests.push({ url: String(params.response?.url ?? ''), status })
          break
        }
        case 'Network.loadingFailed': {
          // A cancelled request is usually the navigation we just replaced.
          if (params.canceled) break
          failedRequests.push({
            url: requestUrls.get(String(params.requestId ?? '')) ?? '',
            error: String(params.errorText ?? 'request failed'),
          })
          break
        }
      }
    })

    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Network.enable')

    let loaded = false
    const navigation = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      const off = cdp!.on((event) => {
        if (event.method !== 'Page.loadEventFired') return
        loaded = true
        clearTimeout(timer)
        off()
        resolve()
      })
    })
    await cdp.send('Page.navigate', { url }, timeoutMs)
    await navigation
    if (settleMs > 0) await Bun.sleep(settleMs)

    const metrics = await readMetrics(cdp, url, timeoutMs)

    const shotParams: Record<string, unknown> = { format: 'png' }
    if (options.fullPage) {
      shotParams.captureBeyondViewport = true
      shotParams.clip = {
        x: 0,
        y: 0,
        width: Math.max(1, metrics.document.width),
        height: Math.min(Math.max(1, metrics.document.height), 6000),
        scale: 1,
      }
    }
    const shot = await cdp.send('Page.captureScreenshot', shotParams, timeoutMs)
    const data = String(shot?.data ?? '')
    if (!data) throw new Error('The browser returned an empty screenshot.')
    if (!loaded) {
      // Not fatal: a page that never fires load can still be rendered.
      consoleEntries.push({ level: 'warning', text: 'The page did not finish loading before the capture.' })
    }

    return {
      png: Buffer.from(data, 'base64'),
      metrics,
      console: consoleEntries.slice(0, 50),
      failedRequests: failedRequests
        .filter((request, index, all) => all.findIndex((r) => r.url === request.url) === index)
        .slice(0, 20),
    }
  } finally {
    unsubscribe()
    cdp?.close()
    await handle?.close()
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
