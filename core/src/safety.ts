/**
 * Path safety and command policy shared by the desktop, web and CLI runtimes.
<<<<<<< HEAD
 * `resolveInside` is pure; `assertNoSymlinkEscape` inspects the filesystem so a
 * symlink cannot turn an otherwise safe path into an escape.
 */

import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative as relativePath } from 'node:path'

=======
 * Everything here is pure so it can be unit tested without a filesystem.
 */

>>>>>>> origin/main
export class PathViolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PathViolationError'
  }
}

/**
 * Resolves `candidate` inside `root`, rejecting traversal, absolute escapes
 * and symlink-free traversal tricks such as `..%2f`.
 */
export function resolveInside(root: string, candidate: string): string {
  const normalisedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
<<<<<<< HEAD
  let decoded: string
  try {
    decoded = decodeURIComponent(candidate)
  } catch {
    // A literal '%' in a filename is not an escape attempt.
    decoded = candidate
  }
  const cleaned = decoded.replace(/\\/g, '/').replace(/^\/+/, '')
=======
  const cleaned = decodeURIComponent(candidate).replace(/\\/g, '/').replace(/^\/+/, '')
>>>>>>> origin/main
  if (cleaned.includes('\u0000')) {
    throw new PathViolationError('Path contains a null byte')
  }
  const parts: string[] = []
  for (const segment of cleaned.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!parts.length) throw new PathViolationError(`Path escapes the workspace: ${candidate}`)
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  const resolved = parts.length ? `${normalisedRoot}/${parts.join('/')}` : normalisedRoot
  if (resolved !== normalisedRoot && !resolved.startsWith(`${normalisedRoot}/`)) {
    throw new PathViolationError(`Path escapes the workspace: ${candidate}`)
  }
  return resolved
}

<<<<<<< HEAD
function realOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Rejects a resolved path whose real location escapes `root` through a
 * symlink or junction. The deepest existing ancestor is resolved, so this
 * also catches a not-yet-created file under a symlinked directory.
 */
export function assertNoSymlinkEscape(root: string, resolved: string): void {
  if (!existsSync(root)) return
  const realRoot = realOrSelf(root)
  let current = resolved
  const missing: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    missing.unshift(basename(current))
    current = parent
  }
  const realTarget = missing.length ? join(realOrSelf(current), ...missing) : realOrSelf(current)
  const rel = relativePath(realRoot, realTarget)
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return
  throw new PathViolationError(`Path escapes the workspace through a symlink: ${resolved}`)
}

=======
>>>>>>> origin/main
export interface CommandPolicyResult {
  allowed: boolean
  requiresApproval: boolean
  reason?: string
}

const ALWAYS_BLOCKED = [
  /\bmkfs(\.\w+)?\b/,
  /\bdd\s+if=.*of=\/dev\//,
  /:\(\)\s*\{\s*:\|:&\s*\};:/,
  /\bshutdown\b|\breboot\b/,
  /\buseradd\b|\bpasswd\b/,
  /\biptables\b/,
  />\s*\/dev\/sd[a-z]/,
  /\bdocker\s+(run|exec).*\/var\/run\/docker\.sock/,
]

const NEEDS_APPROVAL = [
  /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+/,
<<<<<<< HEAD
  /\brm\s+(?:--recursive|--force|--dir)\b/,
  /\bfind\b[^\n]*\s-delete\b/,
=======
>>>>>>> origin/main
  /\bgit\s+push\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
  /\bgit\s+checkout\s+--\s+\./,
  /\bdrop\s+(database|table|schema)\b/i,
  /\btruncate\s+table\b/i,
  /\bdelete\s+from\b/i,
  /\bnpm\s+publish\b|\bbun\s+publish\b/,
  /\bdocker\s+(rm|rmi|system\s+prune|volume\s+rm)\b/,
  /\bcurl\b[^|]*\|\s*(ba)?sh\b/,
  /\bwget\b[^|]*\|\s*(ba)?sh\b/,
  /\bsudo\b/,
  /\bsystemctl\b/,
  /\bapt(-get)?\s+(install|remove|purge)\b/,
  /\bterraform\s+(apply|destroy)\b/,
  /\bkubectl\s+(apply|delete)\b/,
  /\bvercel\b|\bnetlify\s+deploy\b|\bfly\s+deploy\b|\brailway\s+up\b/,
  /\bchmod\s+777\b/,
]

<<<<<<< HEAD
/**
 * Classifies a shell command before it runs. This is a best-effort guard, not a
 * sandbox: rely on container sandboxing for a hard boundary.
 */
=======
/** Classifies a shell command before it runs. */
>>>>>>> origin/main
export function classifyCommand(command: string, docsOnly = false): CommandPolicyResult {
  const cmd = command.trim()
  if (!cmd) return { allowed: false, requiresApproval: false, reason: 'Empty command' }
  for (const re of ALWAYS_BLOCKED) {
    if (re.test(cmd)) {
      return {
        allowed: false,
        requiresApproval: false,
        reason: `Blocked by policy: ${re.source}`,
      }
    }
  }
  for (const re of NEEDS_APPROVAL) {
    if (re.test(cmd)) {
      return {
        allowed: true,
        requiresApproval: true,
        reason: `Requires explicit approval: matches ${re.source}`,
      }
    }
  }
  return { allowed: true, requiresApproval: docsOnly }
}

/** Secrets that must never be committed or printed. */
const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'OpenAI key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Anthropic key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Private key block', re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'Generic API secret', re: /\b(api[_-]?key|secret|password|token)\s*[:=]\s*['"][^'"\s]{16,}['"]/i },
]

/**
 * Replaces known secret values with a marker. Used on command and terminal
 * output before it reaches logs, the UI or a model, so a project secret can
 * never be read back out of a failing command.
 */
export function redactSecrets(text: string, values: Iterable<string>): string {
  let out = text
  for (const value of values) {
    // Very short values would mangle ordinary output.
    if (!value || value.length < 4) continue
    if (!out.includes(value)) continue
    out = out.split(value).join('***')
  }
  return out
}

export function findSecrets(text: string): string[] {
  const found: string[] = []
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(text)) found.push(name)
  }
  return found
}

/** Env vars a sandboxed command is allowed to inherit. */
export const SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TZ',
  'SHELL',
  'TERM',
  'USER',
  'TMPDIR',
  'NODE_ENV',
]

export function scrubEnv(source: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of SAFE_ENV_KEYS) {
    const value = source[key]
    if (value) out[key] = value
  }
  return out
}
