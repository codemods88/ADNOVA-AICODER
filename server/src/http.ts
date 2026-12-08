import { HttpError } from './auth'

export type Handler = (ctx: RequestContext) => Promise<Response> | Response

export interface RequestContext {
  req: Request
  url: URL
  params: Record<string, string>
  body: <T = unknown>() => Promise<T>
  ip: string
}

interface Route {
  method: string
  pattern: RegExp
  keys: string[]
  handler: Handler
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  headers.set('content-type', 'application/json; charset=utf-8')
  headers.set('cache-control', 'no-store')
  headers.set('x-content-type-options', 'nosniff')
  return new Response(JSON.stringify(data), { ...init, headers })
}

export function errorResponse(err: unknown, requestId?: string): Response {
  if (err instanceof HttpError) {
    return json({ error: err.message, details: err.details, requestId }, { status: err.status })
  }
  const message = err instanceof Error ? err.message : String(err)
  const status =
    err instanceof Error && err.name === 'PathViolationError'
      ? 400
      : /not found/i.test(message)
        ? 404
        : 500
  if (status === 500) console.error('[adnova] request failed:', err)
  return json({ error: message, requestId }, { status })
}

function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export class Router {
  private routes: Route[] = []
  add(method: string, path: string, handler: Handler): void {
    const keys: string[] = []
    const pattern = new RegExp(
      '^' +
        path
          .split('/')
          .map((segment) => {
            if (segment.startsWith(':')) {
              keys.push(segment.slice(1))
              return '([^/]+)'
            }
            if (segment.startsWith('*')) {
              keys.push(segment.slice(1) || 'wildcard')
              return '(.*)'
            }
            return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          })
          .join('/') +
        '$',
    )
    this.routes.push({ method: method.toUpperCase(), pattern, keys, handler })
  }

  get(path: string, handler: Handler) {
    this.add('GET', path, handler)
  }
  post(path: string, handler: Handler) {
    this.add('POST', path, handler)
  }
  put(path: string, handler: Handler) {
    this.add('PUT', path, handler)
  }
  patch(path: string, handler: Handler) {
    this.add('PATCH', path, handler)
  }
  delete(path: string, handler: Handler) {
    this.add('DELETE', path, handler)
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
    for (const route of this.routes) {
      if (route.method !== method.toUpperCase()) continue
      const match = route.pattern.exec(pathname)
      if (!match) continue
      const params: Record<string, string> = {}
      route.keys.forEach((key, i) => {
        params[key] = decodeParam(match[i + 1] ?? '')
      })
      return { handler: route.handler, params }
    }
    return null
  }

  allowedMethods(pathname: string): string[] {
    return this.routes
      .filter((r) => r.pattern.test(pathname))
      .map((r) => r.method)
  }
}

/** Sliding-window limiter, keyed by scope + client. In-memory by design. */
export class RateLimiter {
  private buckets = new Map<string, number[]>()

  constructor(
    private limit: number,
    private windowMs: number,
  ) {}

  check(key: string): { ok: boolean; retryAfterSeconds: number } {
    const now = Date.now()
    const hits = (this.buckets.get(key) ?? []).filter((t) => now - t < this.windowMs)
    if (hits.length >= this.limit) {
      const oldest = hits[0] ?? now
      this.buckets.set(key, hits)
      return {
        ok: false,
        retryAfterSeconds: Math.max(1, Math.ceil((this.windowMs - (now - oldest)) / 1000)),
      }
    }
    hits.push(now)
    this.buckets.set(key, hits)
    if (this.buckets.size > 5000) {
      for (const [k, v] of this.buckets) {
        if (!v.length || now - (v.at(-1) ?? 0) > this.windowMs) this.buckets.delete(k)
      }
    }
    return { ok: true, retryAfterSeconds: 0 }
  }
}

export function clientIp(req: Request, fallback = '0.0.0.0', trustProxy = false): string {
  if (trustProxy) {
    const forwarded = req.headers.get('x-forwarded-for')
    if (forwarded) return forwarded.split(',')[0]!.trim()
    const real = req.headers.get('x-real-ip')
    if (real) return real.trim()
  }
  return fallback
}

/** Only same-origin (or explicitly trusted) browser mutations are allowed. */
export function assertSameOrigin(
  req: Request,
  options: { publicUrl: string; trustedOrigins: string[]; allowMissingOrigin?: boolean },
): void {
  const origin = req.headers.get('origin')
  if (!origin) {
    if (options.allowMissingOrigin) return
    throw new HttpError(403, 'Missing Origin header on a state-changing request')
  }
  const allowed = new Set<string>([options.publicUrl, ...options.trustedOrigins])
  try {
    const parsed = new URL(origin)
    if (allowed.has(origin)) return
    if (allowed.has(`${parsed.protocol}//${parsed.host}`)) return
    // Same host as the request is acceptable behind proxies.
    const host = req.headers.get('host')
    if (host && parsed.host === host) return
  } catch {
    /* fall through */
  }
  throw new HttpError(403, `Origin ${origin} is not allowed to perform this action`)
}

export async function readJson<T>(req: Request, maxBytes = 2 * 1024 * 1024): Promise<T> {
  const contentType = req.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) {
    throw new HttpError(415, 'Expected application/json')
  }
  const text = await req.text()
  if (text.length > maxBytes) throw new HttpError(413, 'Request body too large')
  if (!text.trim()) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw new HttpError(400, 'Invalid JSON body')
  }
}

export function randomId(prefix: string, bytes = 8): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return `${prefix}_${Buffer.from(buf).toString('hex')}`
}
