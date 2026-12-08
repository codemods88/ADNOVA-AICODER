import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Db } from './db'

export interface User {
  id: string
  email: string
  name: string
  role: 'admin' | 'user'
  plan: string
  created_at: number
  disabled: number
}

export interface AuthContext {
  user: User
  sessionId?: string
  tokenId?: string
<<<<<<< HEAD
  scopes?: string[]
=======
>>>>>>> origin/main
}

const SESSION_COOKIE = 'adnova_session'
const CSRF_COOKIE = 'adnova_csrf'

export class AuthService {
  constructor(
    private db: Db,
    private options: { sessionTtlHours: number; allowRegistration: boolean },
  ) {}

  static hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex')
  }

  async createUser(input: {
    email: string
    password: string
    name?: string
    role?: 'admin' | 'user'
  }): Promise<User> {
    const email = normaliseEmail(input.email)
    validateEmail(email)
    validatePassword(input.password)
    const exists = this.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', email)
    if (exists) throw new HttpError(409, 'An account with that email already exists')
    const id = `usr_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const hash = await Bun.password.hash(input.password, {
      algorithm: 'argon2id',
      memoryCost: 19456,
      timeCost: 2,
    })
    this.db.run(
      `INSERT INTO users (id, email, name, password_hash, role, plan, created_at)
       VALUES (?, ?, ?, ?, ?, 'free', ?)`,
      id,
      email,
      input.name?.trim() || email.split('@')[0],
      hash,
      input.role ?? 'user',
      Date.now(),
    )
    return this.getUser(id)!
  }

  getUser(id: string): User | null {
    return this.db.get<User>(
      'SELECT id, email, name, role, plan, created_at, disabled FROM users WHERE id = ?',
      id,
    )
  }

  async verifyPassword(email: string, password: string): Promise<User | null> {
    const row = this.db.get<User & { password_hash: string }>(
      'SELECT id, email, name, role, plan, created_at, disabled, password_hash FROM users WHERE email = ?',
      normaliseEmail(email),
    )
    if (!row || row.disabled) return null
    const ok = await Bun.password.verify(password, row.password_hash)
    if (!ok) return null
    this.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', Date.now(), row.id)
    return this.getUser(row.id)
  }

  async changePassword(userId: string, current: string, next: string): Promise<void> {
    const row = this.db.get<{ password_hash: string; email: string }>(
      'SELECT password_hash, email FROM users WHERE id = ?',
      userId,
    )
    if (!row) throw new HttpError(404, 'User not found')
    const ok = await Bun.password.verify(current, row.password_hash)
    if (!ok) throw new HttpError(403, 'Current password is incorrect')
    validatePassword(next)
    const hash = await Bun.password.hash(next, { algorithm: 'argon2id' })
    this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, userId)
    this.db.run('DELETE FROM auth_sessions WHERE user_id = ?', userId)
  }

  createSession(userId: string, meta: { ip?: string; userAgent?: string }): {
    sessionId: string
    cookie: string
  } {
    const token = randomBytes(32).toString('base64url')
    const sessionId = randomUUID()
    const expiresAt = Date.now() + this.options.sessionTtlHours * 3600_000
    this.db.run(
      `INSERT INTO auth_sessions (id, user_id, created_at, expires_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`,
      sessionId,
      userId,
      Date.now(),
      expiresAt,
      meta.ip ?? null,
      (meta.userAgent ?? '').slice(0, 200),
    )
    const value = `${sessionId}.${token}`
    this.db.run(
      'UPDATE auth_sessions SET id = ? WHERE id = ?',
      `${sessionId}.${AuthService.hashToken(token)}`,
      sessionId,
    )
    return { sessionId, cookie: value }
  }

  resolveSession(cookieValue: string | undefined): AuthContext | null {
    if (!cookieValue) return null
    const [sessionId, token] = cookieValue.split('.')
    if (!sessionId || !token) return null
    const key = `${sessionId}.${AuthService.hashToken(token)}`
    const row = this.db.get<{ user_id: string; expires_at: number }>(
      'SELECT user_id, expires_at FROM auth_sessions WHERE id = ?',
      key,
    )
    if (!row || row.expires_at < Date.now()) return null
    const user = this.getUser(row.user_id)
    if (!user || user.disabled) return null
    return { user, sessionId: key }
  }

  destroySession(cookieValue: string | undefined): void {
    if (!cookieValue) return
    const [sessionId, token] = cookieValue.split('.')
    if (!sessionId || !token) return
    this.db.run(
      'DELETE FROM auth_sessions WHERE id = ?',
      `${sessionId}.${AuthService.hashToken(token)}`,
    )
  }

<<<<<<< HEAD
  createApiToken(
    userId: string,
    name: string,
    options: { scopes?: string[]; expiresAt?: number } = {},
  ): { token: string; id: string } {
    const token = `adnova_${randomBytes(24).toString('base64url')}`
    const id = `tok_${randomUUID().slice(0, 12)}`
    const scopes = JSON.stringify(options.scopes ?? ['all'])
    const expiresAt = options.expiresAt ?? null
    this.db.run(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at, scopes_json, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
=======
  createApiToken(userId: string, name: string): { token: string; id: string } {
    const token = `adnova_${randomBytes(24).toString('base64url')}`
    const id = `tok_${randomUUID().slice(0, 12)}`
    this.db.run(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
>>>>>>> origin/main
      id,
      userId,
      name || 'CLI token',
      AuthService.hashToken(token),
      token.slice(0, 12),
      Date.now(),
<<<<<<< HEAD
      scopes,
      expiresAt,
=======
>>>>>>> origin/main
    )
    return { token, id }
  }

  resolveApiToken(token: string | undefined): AuthContext | null {
    if (!token) return null
<<<<<<< HEAD
    const row = this.db.get<{
      id: string
      user_id: string
      scopes_json: string | null
      expires_at: number | null
    }>(
      'SELECT id, user_id, scopes_json, expires_at FROM api_tokens WHERE token_hash = ? AND revoked = 0',
      AuthService.hashToken(token),
    )
    if (!row) return null
    if (row.expires_at && row.expires_at < Date.now()) return null
    const user = this.getUser(row.user_id)
    if (!user || user.disabled) return null
    this.db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', Date.now(), row.id)
    return {
      user,
      tokenId: row.id,
      scopes: row.scopes_json ? JSON.parse(row.scopes_json) : ['all'],
    }
  }

  listTokens(
    userId: string,
  ): Array<{
    id: string
    name: string
    prefix: string
    created_at: number
    last_used_at: number | null
    scopes: string[]
    expires_at: number | null
  }> {
    return this.db.all<{
      id: string
      name: string
      prefix: string
      created_at: number
      last_used_at: number | null
      scopes_json: string | null
      expires_at: number | null
    }>(
      'SELECT id, name, prefix, created_at, last_used_at, scopes_json, expires_at FROM api_tokens WHERE user_id = ? AND revoked = 0 ORDER BY created_at DESC',
      userId,
    ).map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      created_at: row.created_at,
      last_used_at: row.last_used_at,
      scopes: row.scopes_json ? JSON.parse(row.scopes_json) : ['all'],
      expires_at: row.expires_at ?? null,
    }))
=======
    const row = this.db.get<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM api_tokens WHERE token_hash = ? AND revoked = 0',
      AuthService.hashToken(token),
    )
    if (!row) return null
    const user = this.getUser(row.user_id)
    if (!user || user.disabled) return null
    this.db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', Date.now(), row.id)
    return { user, tokenId: row.id }
  }

  listTokens(userId: string): Array<{ id: string; name: string; prefix: string; created_at: number; last_used_at: number | null }> {
    return this.db.all(
      'SELECT id, name, prefix, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND revoked = 0 ORDER BY created_at DESC',
      userId,
    )
>>>>>>> origin/main
  }

  revokeToken(userId: string, id: string): void {
    this.db.run('UPDATE api_tokens SET revoked = 1 WHERE id = ? AND user_id = ?', id, userId)
  }

  cleanupExpired(): void {
    this.db.run('DELETE FROM auth_sessions WHERE expires_at < ?', Date.now())
  }

  get registrationOpen(): boolean {
    return this.options.allowRegistration
  }
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

function normaliseEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase()
}

function validateEmail(email: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
    throw new HttpError(400, 'Enter a valid email address')
  }
}

export function validatePassword(password: string): void {
  if (typeof password !== 'string' || password.length < 10) {
    throw new HttpError(400, 'Password must be at least 10 characters')
  }
  if (password.length > 200) throw new HttpError(400, 'Password is too long')
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
    throw new HttpError(400, 'Password must contain letters and numbers')
  }
}

export function sessionCookieHeader(value: string, maxAgeSeconds: number, secure: boolean): string {
  return [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
    secure ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ')
}

export function clearSessionCookieHeader(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
}

export function csrfCookieHeader(value: string, secure: boolean): string {
  return `${CSRF_COOKIE}=${value}; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 14}${secure ? '; Secure' : ''}`
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const key = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (key) out[key] = decodeURIComponent(value)
  }
  return out
}

export { SESSION_COOKIE, CSRF_COOKIE }
